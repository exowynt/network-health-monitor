'use strict';

const REFRESH_INTERVAL_MS = 10000;

let latencyChart = null;
let packetLossChart = null;
let currentRange = '1h';
let autoRefreshPaused = false;
let refreshTimer = null;
let activeController = null;
let requestCounter = 0;
let lastUpdatedAt = null;
let lastPacketLossChartType = null;

// Formatting helpers
function formatDuration(totalSeconds) {
    if (totalSeconds === null || totalSeconds === undefined || Number.isNaN(totalSeconds)) {
        return '—';
    }
    const sec = Math.max(0, Math.floor(totalSeconds));
    if (sec < 60) return `${sec}s`;
    const days = Math.floor(sec / 86400);
    const hours = Math.floor((sec % 86400) / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    const remSec = sec % 60;

    if (days > 0) return `${days}d ${hours}h ${mins}m`;
    if (hours > 0) return `${hours}h ${mins}m ${remSec}s`;
    return `${mins}m ${remSec}s`;
}

function formatAxisLabel(isoString, range) {
    if (!isoString) return '';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return isoString;

    if (range === '1h' || range === '24h') {
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' +
        d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatFullTimestamp(isoString) {
    if (!isoString) return '—';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return isoString;
    return d.toLocaleString([], {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
    });
}

function formatRelativeAgo(seconds) {
    if (seconds === null || seconds === undefined) return 'never';
    if (seconds < 5) return 'just now';
    if (seconds < 60) return `${seconds}s ago`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    return `${Math.floor(seconds / 3600)}h ago`;
}

function setToneClass(el, tone) {
    el.classList.remove('tone-good', 'tone-warn', 'tone-bad', 'tone-sky');
    if (tone) el.classList.add(tone);
}

// Insert null break points when there is an unexpected time gap between samples/buckets
function buildSeriesWithGaps(pings, isAggregated, expectedStepSec) {
    const gapThresholdMs = Math.max(expectedStepSec * 2.5, 30) * 1000;
    const rawTimestamps = [];
    const avgLatency = [];
    const maxLatency = [];
    const minLatency = [];
    const packetLoss = [];
    const droppedPoints = [];
    const meta = [];

    for (let i = 0; i < pings.length; i++) {
        const item = pings[i];
        const tsStr = isAggregated ? item.time_bucket : item.timestamp;
        const tsMs = Date.parse(tsStr);

        if (i > 0 && !Number.isNaN(tsMs)) {
            const prevStr = isAggregated ? pings[i - 1].time_bucket : pings[i - 1].timestamp;
            const prevMs = Date.parse(prevStr);
            if (!Number.isNaN(prevMs) && (tsMs - prevMs) > gapThresholdMs) {
                rawTimestamps.push(null);
                avgLatency.push(null);
                maxLatency.push(null);
                minLatency.push(null);
                packetLoss.push(null);
                droppedPoints.push(null);
                meta.push({ isGap: true });
            }
        }

        rawTimestamps.push(tsStr);
        if (isAggregated) {
            avgLatency.push(item.avg_latency);
            maxLatency.push(item.max_latency);
            minLatency.push(item.min_latency);
            packetLoss.push(item.packet_loss);
            droppedPoints.push(null);
            meta.push({
                isGap: false,
                sampleCount: item.sample_count,
                failedCount: item.failed_count,
                minLatency: item.min_latency,
                maxLatency: item.max_latency,
            });
        } else {
            const ok = item.success === 1;
            avgLatency.push(ok ? item.latency_ms : null);
            maxLatency.push(null);
            minLatency.push(null);
            packetLoss.push(item.packet_loss);
            droppedPoints.push(ok ? null : 0);
            meta.push({
                isGap: false,
                success: ok,
                rollingLoss: item.packet_loss,
            });
        }
    }

    return {
        rawTimestamps,
        avgLatency,
        maxLatency,
        minLatency,
        packetLoss,
        droppedPoints,
        meta,
    };
}

// Fetch data with race-condition protection
async function fetchData(range, showSpin = false) {
    const reqId = ++requestCounter;
    if (activeController) {
        activeController.abort();
    }
    activeController = new AbortController();

    const refreshBtn = document.getElementById('refresh-btn');
    if (showSpin && refreshBtn) {
        refreshBtn.classList.add('btn-spin');
    }

    try {
        const [statusRes, historyRes] = await Promise.all([
            fetch('/api/status', { signal: activeController.signal }),
            fetch(`/api/history?range=${encodeURIComponent(range)}`, { signal: activeController.signal }),
        ]);

        if (!statusRes.ok || !historyRes.ok) {
            throw new Error(`HTTP ${statusRes.status}/${historyRes.status}`);
        }

        const [status, history] = await Promise.all([
            statusRes.json(),
            historyRes.json(),
        ]);

        if (reqId !== requestCounter) return; // stale response

        lastUpdatedAt = new Date();
        updateHeaderMeta(status, history);
        updateAlertBanner(status);
        updateStatusCard(status);
        updateKpis(history);
        updateCharts(history);
        updateOutageTable(history.outages, history.summary);
        updateExportLinks(range);
    } catch (err) {
        if (err.name === 'AbortError') return;
        console.error('Failed to fetch dashboard data:', err);
        const titleEl = document.getElementById('status-title');
        const subEl = document.getElementById('status-sub');
        const dotEl = document.getElementById('status-dot');
        if (titleEl) titleEl.textContent = 'Connection Error';
        if (subEl) subEl.textContent = 'Unable to reach API';
        if (dotEl) dotEl.className = 'status-dot red';
    } finally {
        if (reqId === requestCounter && refreshBtn) {
            refreshBtn.classList.remove('btn-spin');
        }
    }
}

function updateHeaderMeta(status, history) {
    const targetEl = document.getElementById('meta-target');
    const intervalEl = document.getElementById('meta-interval');
    const updatedEl = document.getElementById('meta-updated');

    if (targetEl) targetEl.textContent = status.target || history.target || '—';
    if (intervalEl) intervalEl.textContent = `${status.interval_seconds || 10}s`;
    if (updatedEl && lastUpdatedAt) {
        updatedEl.textContent = lastUpdatedAt.toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        });
    }
}

function updateAlertBanner(status) {
    const banner = document.getElementById('alert-banner');
    const msgEl = document.getElementById('alert-message');
    const durEl = document.getElementById('alert-duration');
    if (!banner) return;

    banner.classList.remove('hidden', 'alert-outage', 'alert-stale');

    if (status.collector_stale && status.latest_ping) {
        banner.classList.add('alert-stale');
        msgEl.innerHTML = `<strong>Collector Stale</strong> — Last measurement received ${formatRelativeAgo(status.last_seen_seconds)}. Check the collector service.`;
        durEl.textContent = formatFullTimestamp(status.latest_ping.timestamp);
    } else if (status.outage_active && status.active_outage) {
        banner.classList.add('alert-outage');
        msgEl.innerHTML = `<strong>Outage Active</strong> — Connection lost since ${formatFullTimestamp(status.active_outage.start_time)}.`;
        durEl.textContent = `Elapsed: ${formatDuration(status.active_outage.duration_seconds)}`;
    } else {
        banner.classList.add('hidden');
    }
}

function updateStatusCard(status) {
    const dot = document.getElementById('status-dot');
    const title = document.getElementById('status-title');
    const sub = document.getElementById('status-sub');
    const rollingVal = document.getElementById('status-rolling-loss');
    const lastSeenVal = document.getElementById('status-last-seen');

    const state = status.current_status || 'unknown';
    dot.className = `status-dot ${state}`;

    if (state === 'unknown') {
        title.textContent = 'No Data';
        sub.textContent = 'Waiting for first ping';
    } else if (state === 'stale') {
        title.textContent = 'Collector Stale';
        sub.textContent = `Last ping ${formatRelativeAgo(status.last_seen_seconds)}`;
    } else if (status.outage_active) {
        title.textContent = 'Outage Active';
        sub.textContent = `${status.consecutive_failures} consecutive failures`;
    } else if (status.latest_ping && status.latest_ping.success) {
        title.textContent = state === 'green' ? 'Online' : 'Degraded';
        sub.textContent = `Latest RTT: ${status.latest_ping.latency_ms.toFixed(1)} ms`;
    } else {
        title.textContent = 'Packet Dropped';
        sub.textContent = `${status.consecutive_failures} failed check${status.consecutive_failures === 1 ? '' : 's'}`;
    }

    const winSize = status.rolling_window_size || 0;
    rollingVal.textContent = winSize > 0
        ? `${status.rolling_packet_loss.toFixed(2)}% (${winSize} checks)`
        : '—';
    lastSeenVal.textContent = formatRelativeAgo(status.last_seen_seconds);
}

function updateKpis(history) {
    const s = history.summary;
    const avgEl = document.getElementById('kpi-avg');
    const avgSubEl = document.getElementById('kpi-avg-sub');
    const maxEl = document.getElementById('kpi-max');
    const maxSubEl = document.getElementById('kpi-max-sub');
    const jitterEl = document.getElementById('kpi-jitter');
    const jitterSubEl = document.getElementById('kpi-jitter-sub');
    const lossEl = document.getElementById('kpi-loss');
    const lossSubEl = document.getElementById('kpi-loss-sub');
    const uptimeEl = document.getElementById('kpi-uptime');
    const uptimeSubEl = document.getElementById('kpi-uptime-sub');
    const outagesEl = document.getElementById('kpi-outages');
    const outagesSubEl = document.getElementById('kpi-outages-sub');

    if (!s || s.total_pings === 0) {
        [avgEl, maxEl, jitterEl, lossEl, uptimeEl, outagesEl].forEach(el => {
            el.textContent = '—';
            setToneClass(el, null);
        });
        [avgSubEl, maxSubEl, jitterSubEl, lossSubEl, uptimeSubEl, outagesSubEl].forEach(el => {
            el.textContent = 'No samples in range';
        });
        return;
    }

    // Avg latency
    if (s.avg_latency !== null) {
        avgEl.innerHTML = `${s.avg_latency.toFixed(1)}<span class="unit">ms</span>`;
        setToneClass(avgEl, s.avg_latency > 100 ? 'tone-bad' : s.avg_latency > 50 ? 'tone-warn' : 'tone-sky');
        const minTxt = s.min_latency !== null ? s.min_latency.toFixed(1) : '—';
        const p95Txt = s.p95_latency !== null ? s.p95_latency.toFixed(1) : '—';
        avgSubEl.textContent = `Min ${minTxt} · P95 ${p95Txt} ms`;
    } else {
        avgEl.textContent = '—';
        setToneClass(avgEl, 'tone-bad');
        avgSubEl.textContent = 'No successful replies';
    }

    // Max latency
    if (s.max_latency !== null) {
        maxEl.innerHTML = `${s.max_latency.toFixed(1)}<span class="unit">ms</span>`;
        setToneClass(maxEl, s.max_latency > 150 ? 'tone-bad' : s.max_latency > 75 ? 'tone-warn' : null);
        maxSubEl.textContent = `Peak RTT (${history.range})`;
    } else {
        maxEl.textContent = '—';
        setToneClass(maxEl, null);
        maxSubEl.textContent = 'No replies';
    }

    // Jitter
    if (s.jitter_ms !== null) {
        jitterEl.innerHTML = `${s.jitter_ms.toFixed(1)}<span class="unit">ms</span>`;
        setToneClass(jitterEl, s.jitter_ms > 30 ? 'tone-bad' : s.jitter_ms > 10 ? 'tone-warn' : null);
        jitterSubEl.textContent = 'Mean RTT variation';
    } else {
        jitterEl.textContent = '—';
        setToneClass(jitterEl, null);
        jitterSubEl.textContent = 'Insufficient samples';
    }

    // Packet loss
    lossEl.innerHTML = `${s.packet_loss_pct.toFixed(2)}<span class="unit">%</span>`;
    setToneClass(lossEl, s.packet_loss_pct >= 5 ? 'tone-bad' : s.packet_loss_pct > 0 ? 'tone-warn' : 'tone-good');
    lossSubEl.textContent = `${s.failed_pings.toLocaleString()} / ${s.total_pings.toLocaleString()} dropped`;

    // Uptime
    const uptimeFormatted = s.uptime_pct >= 99.95 && s.uptime_pct < 100
        ? s.uptime_pct.toFixed(3)
        : s.uptime_pct.toFixed(2);
    uptimeEl.innerHTML = `${uptimeFormatted}<span class="unit">%</span>`;
    setToneClass(uptimeEl, s.uptime_pct < 99 ? 'tone-bad' : s.uptime_pct < 100 ? 'tone-warn' : 'tone-good');
    uptimeSubEl.textContent = s.downtime_seconds > 0
        ? `Downtime: ${formatDuration(s.downtime_seconds)}`
        : 'Zero downtime';

    // Outages
    outagesEl.textContent = s.outage_count.toLocaleString();
    setToneClass(outagesEl, s.outage_count > 0 ? 'tone-bad' : 'tone-good');
    outagesSubEl.textContent = s.outage_count === 0 ? 'Stable connection' : `In last ${history.range}`;
}

function updateCharts(history) {
    const pings = history.pings || [];
    const isAggregated = history.bucket_seconds > 0;
    const expectedStep = isAggregated ? history.bucket_seconds : (history.interval_seconds || 10);

    const latencyEmpty = document.getElementById('latency-empty');
    const lossEmpty = document.getElementById('loss-empty');
    const latencySubtitle = document.getElementById('latency-subtitle');
    const lossSubtitle = document.getElementById('loss-subtitle');
    const latencyBadge = document.getElementById('latency-badge');
    const lossBadge = document.getElementById('loss-badge');

    if (isAggregated) {
        const mins = Math.round(history.bucket_seconds / 60);
        latencySubtitle.textContent = `${mins}-minute buckets · Avg & Peak RTT`;
        lossSubtitle.textContent = `${mins}-minute bucket packet loss`;
    } else {
        latencySubtitle.textContent = `Raw ${history.interval_seconds || 10}s ICMP checks · Drops marked on baseline`;
        lossSubtitle.textContent = 'Rolling 100-check packet loss window';
    }

    if (pings.length === 0) {
        latencyEmpty.classList.remove('hidden');
        lossEmpty.classList.remove('hidden');
        latencyBadge.textContent = '0 samples';
        lossBadge.textContent = '0% peak';

        if (latencyChart) {
            latencyChart.data.labels = [];
            latencyChart.data.datasets.forEach(ds => { ds.data = []; });
            latencyChart.update('none');
        }
        if (packetLossChart) {
            packetLossChart.data.labels = [];
            packetLossChart.data.datasets.forEach(ds => { ds.data = []; });
            packetLossChart.update('none');
        }
        return;
    }

    latencyEmpty.classList.add('hidden');
    lossEmpty.classList.add('hidden');

    const series = buildSeriesWithGaps(pings, isAggregated, expectedStep);
    const labels = series.rawTimestamps.map(ts => ts ? formatAxisLabel(ts, history.range) : '');

    const totalSamples = history.summary ? history.summary.total_pings : pings.length;
    latencyBadge.textContent = `${totalSamples.toLocaleString()} checks`;

    const maxLossInSeries = series.packetLoss.reduce(
        (acc, v) => (v !== null && v > acc ? v : acc),
        0
    );
    lossBadge.textContent = maxLossInSeries === 0
        ? '0.00% peak loss'
        : `Peak ${maxLossInSeries.toFixed(1)}%`;

    renderLatencyChart(labels, series, isAggregated);
    renderPacketLossChart(labels, series, isAggregated, maxLossInSeries);
}

function renderLatencyChart(labels, series, isAggregated) {
    const datasets = isAggregated
        ? [
            {
                label: 'Avg Latency',
                data: series.avgLatency,
                borderColor: '#38bdf8',
                backgroundColor: 'rgba(56, 189, 248, 0.12)',
                borderWidth: 2,
                fill: true,
                tension: 0.2,
                pointRadius: 0,
                pointHoverRadius: 4,
                pointHoverBackgroundColor: '#38bdf8',
                spanGaps: false,
            },
            {
                label: 'Max Latency',
                data: series.maxLatency,
                borderColor: 'rgba(245, 158, 11, 0.78)',
                backgroundColor: 'transparent',
                borderWidth: 1.5,
                borderDash: [4, 4],
                fill: false,
                tension: 0.2,
                pointRadius: 0,
                pointHoverRadius: 4,
                pointHoverBackgroundColor: '#f59e0b',
                spanGaps: false,
            },
        ]
        : [
            {
                label: 'Latency (ms)',
                data: series.avgLatency,
                borderColor: '#38bdf8',
                backgroundColor: 'rgba(56, 189, 248, 0.12)',
                borderWidth: 1.8,
                fill: true,
                tension: 0.15,
                pointRadius: 0,
                pointHoverRadius: 4,
                pointHoverBackgroundColor: '#38bdf8',
                spanGaps: false,
            },
            {
                label: 'Dropped Ping',
                data: series.droppedPoints,
                borderColor: '#f43f5e',
                backgroundColor: '#f43f5e',
                showLine: false,
                pointRadius: 4,
                pointHoverRadius: 6,
                pointStyle: 'crossRot',
                borderWidth: 2,
            },
        ];

    const tooltipCallbacks = {
        title: (items) => {
            if (!items.length) return '';
            const idx = items[0].dataIndex;
            return formatFullTimestamp(series.rawTimestamps[idx]);
        },
        label: (ctx) => {
            const idx = ctx.dataIndex;
            const info = series.meta[idx];
            if (!info || info.isGap) return null;
            if (!isAggregated && ctx.datasetIndex === 1) {
                return 'Timeout / No Reply';
            }
            if (ctx.parsed.y === null) return null;
            return `${ctx.dataset.label}: ${ctx.parsed.y.toFixed(1)} ms`;
        },
        afterBody: (items) => {
            if (!items.length) return '';
            const info = series.meta[items[0].dataIndex];
            if (!info || info.isGap) return '';
            if (isAggregated) {
                const parts = [];
                if (info.minLatency !== null) parts.push(`Min: ${info.minLatency.toFixed(1)} ms`);
                parts.push(`Samples: ${info.sampleCount}`);
                if (info.failedCount > 0) parts.push(`Dropped: ${info.failedCount}`);
                return parts.join(' · ');
            }
            return '';
        },
    };

    if (!latencyChart) {
        const ctx = document.getElementById('latencyChart').getContext('2d');
        latencyChart = new Chart(ctx, {
            type: 'line',
            data: { labels, datasets },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                layout: { padding: { bottom: 6 } },
                interaction: { mode: 'index', intersect: false },
                scales: {
                    x: {
                        grid: { color: 'rgba(255, 255, 255, 0.04)' },
                        ticks: {
                            color: '#647185',
                            maxTicksLimit: 8,
                            maxRotation: 0,
                            font: { family: 'JetBrains Mono, monospace', size: 11 },
                        },
                    },
                    y: {
                        beginAtZero: true,
                        suggestedMax: 30,
                        grid: { color: 'rgba(255, 255, 255, 0.05)' },
                        ticks: {
                            color: '#647185',
                            font: { family: 'JetBrains Mono, monospace', size: 11 },
                            callback: (val) => `${val} ms`,
                        },
                    },
                },
                plugins: {
                    legend: {
                        display: true,
                        position: 'top',
                        align: 'end',
                        labels: {
                            color: '#98a4b5',
                            boxWidth: 10,
                            boxHeight: 10,
                            usePointStyle: true,
                            font: { size: 11 },
                        },
                    },
                    tooltip: {
                        backgroundColor: '#18202c',
                        titleColor: '#eef2f7',
                        bodyColor: '#cbd5e1',
                        borderColor: 'rgba(255, 255, 255, 0.12)',
                        borderWidth: 1,
                        padding: 10,
                        callbacks: tooltipCallbacks,
                    },
                },
            },
        });
    } else {
        latencyChart.data.labels = labels;
        latencyChart.data.datasets = datasets;
        latencyChart.options.plugins.tooltip.callbacks = tooltipCallbacks;
        latencyChart.update('none');
    }
}

function renderPacketLossChart(labels, series, isAggregated, maxLoss) {
    const desiredType = isAggregated ? 'bar' : 'line';
    const suggestedMax = maxLoss <= 5 ? 5 : maxLoss <= 25 ? 25 : 100;

    const dataset = isAggregated
        ? {
            label: 'Packet Loss (%)',
            data: series.packetLoss,
            backgroundColor: 'rgba(244, 63, 94, 0.78)',
            hoverBackgroundColor: '#f43f5e',
            borderRadius: 2,
            borderWidth: 0,
            barPercentage: 0.85,
            categoryPercentage: 0.9,
        }
        : {
            label: 'Rolling Loss (%)',
            data: series.packetLoss,
            borderColor: '#f43f5e',
            backgroundColor: 'rgba(244, 63, 94, 0.16)',
            borderWidth: 1.8,
            fill: true,
            stepped: 'before',
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBackgroundColor: '#f43f5e',
            spanGaps: false,
        };

    const tooltipCallbacks = {
        title: (items) => {
            if (!items.length) return '';
            return formatFullTimestamp(series.rawTimestamps[items[0].dataIndex]);
        },
        label: (ctx) => {
            const info = series.meta[ctx.dataIndex];
            if (!info || info.isGap || ctx.parsed.y === null) return null;
            if (isAggregated) {
                return `Loss: ${ctx.parsed.y.toFixed(2)}% (${info.failedCount}/${info.sampleCount} dropped)`;
            }
            const pingState = info.success ? 'Reply OK' : 'Ping Dropped';
            return `Rolling Loss: ${ctx.parsed.y.toFixed(2)}% (${pingState})`;
        },
    };

    if (packetLossChart && lastPacketLossChartType !== desiredType) {
        packetLossChart.destroy();
        packetLossChart = null;
    }

    if (!packetLossChart) {
        const ctx = document.getElementById('packetLossChart').getContext('2d');
        lastPacketLossChartType = desiredType;
        packetLossChart = new Chart(ctx, {
            type: desiredType,
            data: { labels, datasets: [dataset] },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                layout: { padding: { bottom: 6 } },
                interaction: { mode: 'index', intersect: false },
                scales: {
                    x: {
                        grid: { color: 'rgba(255, 255, 255, 0.04)' },
                        ticks: {
                            color: '#647185',
                            maxTicksLimit: 8,
                            maxRotation: 0,
                            font: { family: 'JetBrains Mono, monospace', size: 11 },
                        },
                    },
                    y: {
                        beginAtZero: true,
                        max: 100,
                        suggestedMax,
                        grid: { color: 'rgba(255, 255, 255, 0.05)' },
                        ticks: {
                            color: '#647185',
                            font: { family: 'JetBrains Mono, monospace', size: 11 },
                            callback: (val) => `${val}%`,
                        },
                    },
                },
                plugins: {
                    legend: {
                        display: true,
                        position: 'top',
                        align: 'end',
                        labels: {
                            color: '#98a4b5',
                            boxWidth: 10,
                            boxHeight: 10,
                            usePointStyle: true,
                            font: { size: 11 },
                        },
                    },
                    tooltip: {
                        backgroundColor: '#18202c',
                        titleColor: '#eef2f7',
                        bodyColor: '#cbd5e1',
                        borderColor: 'rgba(255, 255, 255, 0.12)',
                        borderWidth: 1,
                        padding: 10,
                        callbacks: tooltipCallbacks,
                    },
                },
            },
        });
        // Allow Y axis to adapt nicely when loss is low, bounded at 100%
        packetLossChart.options.scales.y.max = maxLoss > 25 ? 100 : undefined;
        packetLossChart.options.scales.y.suggestedMax = suggestedMax;
        packetLossChart.update('none');
    } else {
        packetLossChart.data.labels = labels;
        packetLossChart.data.datasets = [dataset];
        packetLossChart.options.scales.y.max = maxLoss > 25 ? 100 : undefined;
        packetLossChart.options.scales.y.suggestedMax = suggestedMax;
        packetLossChart.options.plugins.tooltip.callbacks = tooltipCallbacks;
        packetLossChart.update('none');
    }
}

function updateOutageTable(outages, summary) {
    const tbody = document.querySelector('#outages-table tbody');
    const countPill = document.getElementById('outages-count-pill');

    const count = outages ? outages.length : 0;
    const downtimeText = summary && summary.downtime_seconds > 0
        ? `${count} · ${formatDuration(summary.downtime_seconds)} total`
        : `${count}`;
    if (countPill) countPill.textContent = downtimeText;

    if (!outages || outages.length === 0) {
        tbody.innerHTML = '<tr class="empty-row"><td colspan="4">No outages recorded in the selected time range.</td></tr>';
        return;
    }

    tbody.innerHTML = outages.map(o => {
        const badge = o.ongoing
            ? '<span class="badge badge-ongoing">Ongoing</span>'
            : '<span class="badge badge-resolved">Resolved</span>';
        const startStr = formatFullTimestamp(o.start_time);
        const endStr = o.end_time ? formatFullTimestamp(o.end_time) : 'In progress';
        const durStr = formatDuration(o.duration_seconds);

        return `
            <tr>
                <td>${badge}</td>
                <td class="cell-mono">${startStr}</td>
                <td class="cell-mono">${endStr}</td>
                <td class="cell-mono">${durStr}</td>
            </tr>
        `;
    }).join('');
}

function updateExportLinks(range) {
    const pingsExport = document.getElementById('export-pings-link');
    const outagesExport = document.getElementById('export-outages-link');
    if (pingsExport) {
        pingsExport.href = `/api/export?range=${encodeURIComponent(range)}&type=pings`;
    }
    if (outagesExport) {
        outagesExport.href = `/api/export?range=${encodeURIComponent(range)}&type=outages`;
    }
}

function startPolling() {
    stopPolling();
    if (!autoRefreshPaused) {
        refreshTimer = setInterval(() => {
            if (document.visibilityState === 'visible') {
                fetchData(currentRange);
            }
        }, REFRESH_INTERVAL_MS);
    }
}

function stopPolling() {
    if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
    }
}

// Event bindings
document.querySelectorAll('.range-selector button').forEach(btn => {
    btn.addEventListener('click', () => {
        const nextRange = btn.dataset.range;
        if (nextRange === currentRange) return;

        document.querySelectorAll('.range-selector button').forEach(b => {
            b.classList.remove('active');
            b.setAttribute('aria-pressed', 'false');
        });
        btn.classList.add('active');
        btn.setAttribute('aria-pressed', 'true');

        currentRange = nextRange;
        fetchData(currentRange, true);
    });
});

document.getElementById('refresh-btn').addEventListener('click', () => {
    fetchData(currentRange, true);
});

document.getElementById('pause-btn').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    autoRefreshPaused = !autoRefreshPaused;
    btn.classList.toggle('btn-paused', autoRefreshPaused);
    btn.setAttribute('aria-pressed', String(autoRefreshPaused));
    btn.querySelector('.pause-label').textContent = autoRefreshPaused ? 'Paused' : 'Live (10s)';
    if (autoRefreshPaused) {
        stopPolling();
    } else {
        fetchData(currentRange);
        startPolling();
    }
});

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !autoRefreshPaused) {
        fetchData(currentRange);
    }
});

// Boot
fetchData(currentRange);
startPolling();
