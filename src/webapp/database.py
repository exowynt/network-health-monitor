from collections import deque
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import os
import sqlite3

# Compute the absolute path to the project root.
# This script is in src/webapp/; project root is two levels up.
PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
DEFAULT_CONFIG_PATH = os.path.join(PROJECT_ROOT, 'config', 'config.txt')

RANGES = {
    '1h':  {'seconds': 3600,        'bucket_seconds': 0},    # raw pings + rolling loss
    '24h': {'seconds': 86400,       'bucket_seconds': 60},   # 1-minute buckets
    '7d':  {'seconds': 7 * 86400,   'bucket_seconds': 300},  # 5-minute buckets
    '30d': {'seconds': 30 * 86400,  'bucket_seconds': 900},  # 15-minute buckets
}

ROLLING_LOSS_WINDOW = 100


def load_config(config_path=DEFAULT_CONFIG_PATH):
    """Read collector configuration from config/config.txt with sensible defaults."""
    cfg = {
        'target': '8.8.8.8',
        'interval_seconds': 10,
        'timeout_seconds': 2,
        'db_path': os.path.join(PROJECT_ROOT, 'data', 'network_health.db'),
    }
    if os.path.isfile(config_path):
        with open(config_path, 'r', encoding='utf-8') as f:
            for raw_line in f:
                line = raw_line.split('#', 1)[0].strip()
                if not line or '=' not in line:
                    continue
                key, value = (part.strip() for part in line.split('=', 1))
                if key == 'target' and value:
                    cfg['target'] = value
                elif key == 'interval_seconds':
                    try:
                        cfg['interval_seconds'] = max(1, int(value))
                    except ValueError:
                        pass
                elif key == 'timeout_seconds':
                    try:
                        cfg['timeout_seconds'] = max(1, int(value))
                    except ValueError:
                        pass
                elif key == 'db_path' and value:
                    cfg['db_path'] = (
                        value if os.path.isabs(value)
                        else os.path.abspath(os.path.join(PROJECT_ROOT, value))
                    )

    env_db = os.environ.get('NHM_DB_PATH')
    if env_db:
        cfg['db_path'] = (
            env_db if os.path.isabs(env_db)
            else os.path.abspath(os.path.join(PROJECT_ROOT, env_db))
        )
    return cfg


CONFIG = load_config()
DB_PATH = CONFIG['db_path']


def get_db_path():
    """Return the active database path (respecting runtime overrides/env)."""
    env_db = os.environ.get('NHM_DB_PATH')
    if env_db:
        return (
            env_db if os.path.isabs(env_db)
            else os.path.abspath(os.path.join(PROJECT_ROOT, env_db))
        )
    return DB_PATH


def parse_utc_timestamp(ts_str):
    """Parse an ISO-8601 or SQLite UTC timestamp string into an aware UTC datetime."""
    if not ts_str:
        return None
    normalized = ts_str.strip().replace(' ', 'T')
    if normalized.endswith('Z'):
        normalized = normalized[:-1]
    dt = datetime.fromisoformat(normalized)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def format_utc_iso(value):
    """Normalize a datetime or timestamp string into canonical YYYY-MM-DDTHH:MM:SSZ."""
    if value is None:
        return None
    if isinstance(value, str):
        dt = parse_utc_timestamp(value)
    else:
        dt = value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
    return dt.replace(microsecond=0).strftime('%Y-%m-%dT%H:%M:%SZ')


def utc_now():
    """Return current UTC datetime truncated to whole seconds."""
    return datetime.now(timezone.utc).replace(microsecond=0)


def _cutoff_str(range_key, now_dt):
    """Compute the SQLite UTC ISO-8601 cutoff string compatible with both legacy and Z timestamps."""
    window_seconds = RANGES[range_key]['seconds']
    cutoff_dt = now_dt - timedelta(seconds=window_seconds)
    # Omit trailing 'Z' so string comparison >= matches both legacy 'YYYY-MM-DDTHH:MM:SS'
    # and canonical 'YYYY-MM-DDTHH:MM:SSZ' rows while still using the timestamp index.
    return cutoff_dt, cutoff_dt.strftime('%Y-%m-%dT%H:%M:%S')


def get_connection():
    """Open a connection to the SQLite database with concurrency settings."""
    db_path = get_db_path()
    parent = os.path.dirname(db_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000;")
    return conn


@contextmanager
def db_connection():
    """Context manager that guarantees connections are closed."""
    conn = get_connection()
    try:
        yield conn
    finally:
        conn.close()


def init_db():
    """Ensure schema, WAL mode, and query indexes exist."""
    with db_connection() as conn:
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA synchronous = NORMAL;")
        conn.execute("""
            CREATE TABLE IF NOT EXISTS ping_results (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                target TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                latency_ms REAL,
                success INTEGER NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS outages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                start_time TEXT NOT NULL,
                end_time TEXT
            )
        """)
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_ping_results_timestamp "
            "ON ping_results(timestamp)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_ping_results_target_timestamp "
            "ON ping_results(target, timestamp)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_outages_start_time "
            "ON outages(start_time)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_outages_end_time "
            "ON outages(end_time)"
        )
        conn.commit()


def get_latest_ping():
    """Return the most recent ping result as a dict with canonical UTC timestamp, or None."""
    with db_connection() as conn:
        row = conn.execute(
            "SELECT id, target, timestamp, latency_ms, success "
            "FROM ping_results ORDER BY id DESC LIMIT 1"
        ).fetchone()
    if row is None:
        return None
    item = dict(row)
    item['timestamp'] = format_utc_iso(item['timestamp'])
    return item


def get_rolling_metrics(window_size=ROLLING_LOSS_WINDOW):
    """
    Calculate rolling packet loss over the last `window_size` checks
    and count trailing consecutive failures.
    """
    with db_connection() as conn:
        rows = conn.execute(
            "SELECT success FROM ping_results ORDER BY id DESC LIMIT ?",
            (window_size,),
        ).fetchall()

    total = len(rows)
    if total == 0:
        return {
            'rolling_packet_loss': 0.0,
            'rolling_window_size': 0,
            'consecutive_failures': 0,
        }

    failed = sum(1 for r in rows if r['success'] == 0)
    consecutive_failures = 0
    for r in rows:
        if r['success'] == 0:
            consecutive_failures += 1
        else:
            break

    return {
        'rolling_packet_loss': round((failed * 100.0) / total, 2),
        'rolling_window_size': total,
        'consecutive_failures': consecutive_failures,
    }


def get_active_outage(now_dt=None):
    """Return the active (ongoing) outage dict, or None if no outage is active."""
    now_dt = now_dt or utc_now()
    with db_connection() as conn:
        row = conn.execute(
            "SELECT id, start_time, end_time FROM outages "
            "WHERE end_time IS NULL ORDER BY id DESC LIMIT 1"
        ).fetchone()
    if row is None:
        return None
    start_dt = parse_utc_timestamp(row['start_time'])
    duration_seconds = max(0, int((now_dt - start_dt).total_seconds())) if start_dt else 0
    return {
        'id': row['id'],
        'start_time': format_utc_iso(row['start_time']),
        'end_time': None,
        'duration_seconds': duration_seconds,
        'ongoing': True,
    }


def is_outage_active():
    """Return True if there's an outage with no end_time (ongoing)."""
    return get_active_outage() is not None


def get_recent_outages(limit=5):
    """Return the most recent completed outages."""
    with db_connection() as conn:
        rows = conn.execute(
            "SELECT id, start_time, end_time FROM outages "
            "WHERE end_time IS NOT NULL ORDER BY id DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return [
        {
            'id': r['id'],
            'start_time': format_utc_iso(r['start_time']),
            'end_time': format_utc_iso(r['end_time']),
        }
        for r in rows
    ]


def get_ping_history(range_key, now_dt=None):
    """
    Return ping data for the given range.
    - '1h': raw pings with rolling packet loss percentage (using prior checks for warm-up)
    - '24h', '7d', '30d': time-bucketed avg/min/max latency and exact packet loss
    """
    if range_key not in RANGES:
        return []

    now_dt = now_dt or utc_now()
    _, cutoff = _cutoff_str(range_key, now_dt)
    bucket_seconds = RANGES[range_key]['bucket_seconds']

    with db_connection() as conn:
        if bucket_seconds == 0:
            # Fetch prior checks before cutoff so rolling packet loss is accurate at the left edge
            lookback_rows = conn.execute(
                """
                SELECT success
                FROM ping_results
                WHERE timestamp < ?
                ORDER BY timestamp DESC, id DESC
                LIMIT ?
                """,
                (cutoff, ROLLING_LOSS_WINDOW - 1),
            ).fetchall()

            rows = conn.execute(
                """
                SELECT timestamp, latency_ms, success
                FROM ping_results
                WHERE timestamp >= ?
                ORDER BY timestamp ASC, id ASC
                """,
                (cutoff,),
            ).fetchall()

            # Maintain rolling window of last ROLLING_LOSS_WINDOW checks
            window = deque(
                (r['success'] for r in reversed(lookback_rows)),
                maxlen=ROLLING_LOSS_WINDOW,
            )
            failed_in_window = sum(1 for s in window if s == 0)

            result = []
            for r in rows:
                success = int(r['success'])
                if len(window) == ROLLING_LOSS_WINDOW:
                    oldest = window[0]
                    if oldest == 0:
                        failed_in_window -= 1
                window.append(success)
                if success == 0:
                    failed_in_window += 1

                rolling_loss = round((failed_in_window * 100.0) / len(window), 2)
                result.append({
                    'timestamp': format_utc_iso(r['timestamp']),
                    'latency_ms': round(r['latency_ms'], 2) if r['latency_ms'] is not None else None,
                    'success': success,
                    'packet_loss': rolling_loss,
                })
            return result

        # Aggregated view (parameterized bucket size, canonical UTC Z bucket timestamps)
        rows = conn.execute(
            """
            SELECT
                (CAST(strftime('%s', timestamp) AS INTEGER) / ?) * ? AS bucket_epoch,
                strftime(
                    '%Y-%m-%dT%H:%M:%SZ',
                    (CAST(strftime('%s', timestamp) AS INTEGER) / ?) * ?,
                    'unixepoch'
                ) AS bucket,
                AVG(CASE WHEN success = 1 THEN latency_ms END) AS avg_latency,
                MIN(CASE WHEN success = 1 THEN latency_ms END) AS min_latency,
                MAX(CASE WHEN success = 1 THEN latency_ms END) AS max_latency,
                SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS success_count,
                SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failed_count,
                COUNT(*) AS sample_count,
                SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) * 100.0 / COUNT(*) AS packet_loss
            FROM ping_results
            WHERE timestamp >= ?
            GROUP BY bucket_epoch
            ORDER BY bucket_epoch ASC
            """,
            (bucket_seconds, bucket_seconds, bucket_seconds, bucket_seconds, cutoff),
        ).fetchall()

    return [
        {
            'time_bucket': r['bucket'],
            'avg_latency': round(r['avg_latency'], 2) if r['avg_latency'] is not None else None,
            'min_latency': round(r['min_latency'], 2) if r['min_latency'] is not None else None,
            'max_latency': round(r['max_latency'], 2) if r['max_latency'] is not None else None,
            'packet_loss': round(r['packet_loss'], 2),
            'sample_count': r['sample_count'],
            'success_count': r['success_count'],
            'failed_count': r['failed_count'],
        }
        for r in rows
    ]


def get_outages_in_range(range_key, now_dt=None):
    """Return outages overlapping the selected time range with canonical UTC timestamps and durations."""
    if range_key not in RANGES:
        return []

    now_dt = now_dt or utc_now()
    cutoff_dt, cutoff = _cutoff_str(range_key, now_dt)

    with db_connection() as conn:
        rows = conn.execute(
            """
            SELECT id, start_time, end_time
            FROM outages
            WHERE start_time >= ?
               OR end_time IS NULL
               OR end_time >= ?
            ORDER BY start_time DESC, id DESC
            """,
            (cutoff, cutoff),
        ).fetchall()

    outages = []
    for r in rows:
        start_dt = parse_utc_timestamp(r['start_time'])
        end_dt = parse_utc_timestamp(r['end_time']) if r['end_time'] else None
        effective_end = end_dt or now_dt

        if start_dt is None:
            continue
        # Ensure overlap strictly holds (guards against edge timestamp formatting differences)
        if effective_end < cutoff_dt:
            continue

        total_dur = max(0, int((effective_end - start_dt).total_seconds()))
        clamped_start = max(start_dt, cutoff_dt)
        clamped_end = min(effective_end, now_dt)
        clamped_dur = max(0, int((clamped_end - clamped_start).total_seconds()))

        outages.append({
            'id': r['id'],
            'start_time': format_utc_iso(start_dt),
            'end_time': format_utc_iso(end_dt) if end_dt else None,
            'duration_seconds': total_dur,
            'clamped_duration_seconds': clamped_dur,
            'ongoing': end_dt is None,
        })
    return outages


def _merged_downtime_seconds(outages, window_start, window_end):
    """Merge overlapping outage intervals clamped to [window_start, window_end]."""
    intervals = []
    for o in outages:
        start_dt = parse_utc_timestamp(o['start_time'])
        end_dt = parse_utc_timestamp(o['end_time']) if o['end_time'] else window_end
        if start_dt is None or end_dt is None:
            continue
        s = max(start_dt, window_start)
        e = min(end_dt, window_end)
        if e > s:
            intervals.append((s, e))

    if not intervals:
        return 0

    intervals.sort(key=lambda pair: pair[0])
    merged = [intervals[0]]
    for s, e in intervals[1:]:
        prev_s, prev_e = merged[-1]
        if s <= prev_e:
            merged[-1] = (prev_s, max(prev_e, e))
        else:
            merged.append((s, e))

    return int(sum((e - s).total_seconds() for s, e in merged))


def get_range_summary(range_key, outages=None, now_dt=None):
    """
    Compute exact summary statistics directly from raw ping_results in SQL
    plus clamped/merged outage downtime and uptime percentage.
    """
    if range_key not in RANGES:
        return None

    now_dt = now_dt or utc_now()
    cutoff_dt, cutoff = _cutoff_str(range_key, now_dt)
    window_seconds = RANGES[range_key]['seconds']

    if outages is None:
        outages = get_outages_in_range(range_key, now_dt=now_dt)

    with db_connection() as conn:
        agg = conn.execute(
            """
            SELECT
                COUNT(*) AS total_pings,
                SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS successful_pings,
                SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failed_pings,
                AVG(CASE WHEN success = 1 THEN latency_ms END) AS avg_latency,
                MIN(CASE WHEN success = 1 THEN latency_ms END) AS min_latency,
                MAX(CASE WHEN success = 1 THEN latency_ms END) AS max_latency
            FROM ping_results
            WHERE timestamp >= ?
            """,
            (cutoff,),
        ).fetchone()

        total_pings = agg['total_pings'] or 0
        successful_pings = agg['successful_pings'] or 0
        failed_pings = agg['failed_pings'] or 0

        p95_latency = None
        jitter_ms = None

        if successful_pings > 0:
            p95_offset = int((successful_pings - 1) * 0.95)
            p95_row = conn.execute(
                """
                SELECT latency_ms
                FROM ping_results
                WHERE timestamp >= ? AND success = 1 AND latency_ms IS NOT NULL
                ORDER BY latency_ms ASC
                LIMIT 1 OFFSET ?
                """,
                (cutoff, p95_offset),
            ).fetchone()
            if p95_row is not None:
                p95_latency = round(p95_row['latency_ms'], 2)

            if successful_pings > 1:
                jitter_row = conn.execute(
                    """
                    SELECT AVG(ABS(latency_ms - prev_latency)) AS jitter
                    FROM (
                        SELECT
                            latency_ms,
                            LAG(latency_ms) OVER (ORDER BY timestamp ASC, id ASC) AS prev_latency
                        FROM ping_results
                        WHERE timestamp >= ? AND success = 1 AND latency_ms IS NOT NULL
                    )
                    WHERE prev_latency IS NOT NULL
                    """,
                    (cutoff,),
                ).fetchone()
                if jitter_row is not None and jitter_row['jitter'] is not None:
                    jitter_ms = round(jitter_row['jitter'], 2)
            else:
                jitter_ms = 0.0

    downtime_seconds = _merged_downtime_seconds(outages, cutoff_dt, now_dt)
    uptime_pct = round(
        max(0.0, min(100.0, ((window_seconds - downtime_seconds) / window_seconds) * 100.0)),
        3,
    )
    packet_loss_pct = (
        round((failed_pings * 100.0) / total_pings, 2) if total_pings > 0 else 0.0
    )

    return {
        'total_pings': total_pings,
        'successful_pings': successful_pings,
        'failed_pings': failed_pings,
        'avg_latency': round(agg['avg_latency'], 2) if agg['avg_latency'] is not None else None,
        'min_latency': round(agg['min_latency'], 2) if agg['min_latency'] is not None else None,
        'max_latency': round(agg['max_latency'], 2) if agg['max_latency'] is not None else None,
        'p95_latency': p95_latency,
        'jitter_ms': jitter_ms,
        'packet_loss_pct': packet_loss_pct,
        'outage_count': len(outages),
        'downtime_seconds': downtime_seconds,
        'uptime_pct': uptime_pct,
        'window_seconds': window_seconds,
    }
