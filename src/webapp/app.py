import csv
import io
import os
from flask import Flask, Response, jsonify, render_template, request
import database

app = Flask(__name__)
database.init_db()


def _validate_range(range_key):
    return range_key if range_key in database.RANGES else '1h'


@app.route('/')
def index():
    return render_template('index.html')


@app.route('/api/status')
def api_status():
    now_dt = database.utc_now()
    latest = database.get_latest_ping()
    active_outage = database.get_active_outage(now_dt=now_dt)
    outage_active = active_outage is not None
    rolling = database.get_rolling_metrics()

    interval_seconds = database.CONFIG['interval_seconds']
    stale_threshold = max(60, interval_seconds * 3)

    last_seen_seconds = None
    collector_stale = True
    if latest is not None:
        latest_dt = database.parse_utc_timestamp(latest['timestamp'])
        if latest_dt is not None:
            last_seen_seconds = max(0, int((now_dt - latest_dt).total_seconds()))
            collector_stale = last_seen_seconds > stale_threshold

    rolling_loss = rolling['rolling_packet_loss']

    # Determine status color based on outage, collector freshness, latency, and rolling packet loss
    if latest is None:
        status = 'unknown'
    elif collector_stale:
        status = 'stale'
    elif outage_active:
        status = 'red'
    elif rolling_loss >= 5.0 or (
        latest['success'] and latest['latency_ms'] is not None and latest['latency_ms'] > 100
    ):
        status = 'red'
    elif (
        not latest['success']
        or rolling_loss >= 1.0
        or (latest['success'] and latest['latency_ms'] is not None and latest['latency_ms'] > 50)
    ):
        status = 'yellow'
    else:
        status = 'green'

    target = (latest['target'] if latest and latest.get('target') else database.CONFIG['target'])

    return jsonify({
        'current_status': status,
        'latest_ping': latest,
        'outage_active': outage_active,
        'active_outage': active_outage,
        'rolling_packet_loss': rolling_loss,
        'rolling_window_size': rolling['rolling_window_size'],
        'consecutive_failures': rolling['consecutive_failures'],
        'collector_stale': collector_stale,
        'last_seen_seconds': last_seen_seconds,
        'target': target,
        'interval_seconds': interval_seconds,
        'server_time': database.format_utc_iso(now_dt),
    })


@app.route('/api/history')
def api_history():
    range_key = _validate_range(request.args.get('range', '1h'))
    now_dt = database.utc_now()

    ping_data = database.get_ping_history(range_key, now_dt=now_dt)
    outages = database.get_outages_in_range(range_key, now_dt=now_dt)
    summary = database.get_range_summary(range_key, outages=outages, now_dt=now_dt)

    return jsonify({
        'range': range_key,
        'bucket_seconds': database.RANGES[range_key]['bucket_seconds'],
        'interval_seconds': database.CONFIG['interval_seconds'],
        'target': database.CONFIG['target'],
        'server_time': database.format_utc_iso(now_dt),
        'summary': summary,
        'pings': ping_data,
        'outages': outages,
    })


@app.route('/api/export')
def api_export():
    """Export ping history or outage log as CSV for ISP troubleshooting/reporting."""
    range_key = _validate_range(request.args.get('range', '24h'))
    export_type = request.args.get('type', 'pings')
    now_dt = database.utc_now()

    output = io.StringIO()
    writer = csv.writer(output)

    if export_type == 'outages':
        outages = database.get_outages_in_range(range_key, now_dt=now_dt)
        writer.writerow(['id', 'start_time_utc', 'end_time_utc', 'duration_seconds', 'ongoing'])
        for o in outages:
            writer.writerow([
                o['id'],
                o['start_time'],
                o['end_time'] or '',
                o['duration_seconds'],
                'yes' if o['ongoing'] else 'no',
            ])
        filename = f'network-health-outages-{range_key}.csv'
    else:
        pings = database.get_ping_history(range_key, now_dt=now_dt)
        if database.RANGES[range_key]['bucket_seconds'] == 0:
            writer.writerow(['timestamp_utc', 'latency_ms', 'success', 'rolling_packet_loss_pct'])
            for p in pings:
                writer.writerow([
                    p['timestamp'],
                    '' if p['latency_ms'] is None else p['latency_ms'],
                    p['success'],
                    p['packet_loss'],
                ])
        else:
            writer.writerow([
                'time_bucket_utc',
                'avg_latency_ms',
                'min_latency_ms',
                'max_latency_ms',
                'packet_loss_pct',
                'sample_count',
                'success_count',
                'failed_count',
            ])
            for b in pings:
                writer.writerow([
                    b['time_bucket'],
                    '' if b['avg_latency'] is None else b['avg_latency'],
                    '' if b['min_latency'] is None else b['min_latency'],
                    '' if b['max_latency'] is None else b['max_latency'],
                    b['packet_loss'],
                    b['sample_count'],
                    b['success_count'],
                    b['failed_count'],
                ])
        filename = f'network-health-pings-{range_key}.csv'

    return Response(
        output.getvalue(),
        mimetype='text/csv; charset=utf-8',
        headers={'Content-Disposition': f'attachment; filename="{filename}"'},
    )


if __name__ == '__main__':
    debug_mode = os.environ.get('FLASK_DEBUG', '').lower() in {'1', 'true', 'yes'}
    port = int(os.environ.get('PORT', '5000'))
    app.run(host='0.0.0.0', port=port, debug=debug_mode)
