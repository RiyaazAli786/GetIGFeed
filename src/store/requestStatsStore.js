'use strict';

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data');
const STATS_FILE = path.join(DATA_DIR, 'request-stats.json');

const MAX_HOURLY_BUCKETS = 48;
const MAX_DAILY_BUCKETS = 365;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const KNOWN_PROVIDERS = [
  { key: 'bridge', label: 'FeedPilot Bridge' },
  { key: 'graphql', label: 'Instagram GraphQL' },
  { key: 'private_api', label: 'Instagram Private API' },
  { key: 'fastdl', label: 'FastDL' },
  { key: 'igram', label: 'IGram' },
  { key: 'anonyig', label: 'AnonyIG' },
];

function emptyState() {
  return {
    totals: {
      bridge: { success: 0, failed: 0 },
      pool: { success: 0, failed: 0 },
      providers: {},
    },
    hourly: {},
    daily: {},
  };
}

function emptyBucket() {
  return {
    bridgeSuccess: 0,
    bridgeFailed: 0,
    poolSuccess: 0,
    poolFailed: 0,
    providers: {},
  };
}

let state = null;
let flushTimer = null;

function ensureLoaded() {
  if (state) return state;
  try {
    if (fs.existsSync(STATS_FILE)) {
      const raw = fs.readFileSync(STATS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      state = {
        totals: {
          bridge: {
            success: Number(parsed?.totals?.bridge?.success) || 0,
            failed: Number(parsed?.totals?.bridge?.failed) || 0,
          },
          pool: {
            success: Number(parsed?.totals?.pool?.success) || 0,
            failed: Number(parsed?.totals?.pool?.failed) || 0,
          },
          providers: parsed?.totals?.providers && typeof parsed.totals.providers === 'object'
            ? parsed.totals.providers
            : {},
        },
        hourly: parsed?.hourly && typeof parsed.hourly === 'object' ? parsed.hourly : {},
        daily: parsed?.daily && typeof parsed.daily === 'object' ? parsed.daily : {},
      };
      return state;
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[requestStatsStore] failed to load stats:', err.message);
  }
  state = emptyState();
  return state;
}

function flushToDisk() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${STATS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ensureLoaded(), null, 2));
    fs.renameSync(tmp, STATS_FILE);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[requestStatsStore] failed to persist stats:', err.message);
  }
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushToDisk();
  }, 500);
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
}

function hourKeyUtc(date) {
  return date.toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

function dayKeyUtc(date) {
  return date.toISOString().slice(0, 10); // YYYY-MM-DD
}

function pruneMap(map, maxEntries) {
  const keys = Object.keys(map).sort();
  if (keys.length <= maxEntries) return;
  const toDelete = keys.slice(0, keys.length - maxEntries);
  for (const k of toDelete) delete map[k];
}

function bumpProviderCounter(providersMap, providerKey, isSuccess) {
  if (!providerKey) return;
  const key = String(providerKey).trim().toLowerCase();
  if (!key) return;
  if (!providersMap[key]) providersMap[key] = { success: 0, failed: 0 };
  if (isSuccess) {
    providersMap[key].success += 1;
  } else {
    providersMap[key].failed += 1;
  }
}

/**
 * Record one bridge or pool request outcome.
 * @param {{ source: 'bridge' | 'pool', success: boolean, provider?: string, at?: Date }} entry
 */
function recordRequest({ source, success, provider, at = new Date() }) {
  const normalizedSource = source === 'bridge' ? 'bridge' : 'pool';
  const isSuccess = Boolean(success);
  const current = ensureLoaded();

  if (isSuccess) {
    current.totals[normalizedSource].success += 1;
  } else {
    current.totals[normalizedSource].failed += 1;
  }

  const hKey = hourKeyUtc(at);
  if (!current.hourly[hKey]) current.hourly[hKey] = emptyBucket();
  const hBucket = current.hourly[hKey];

  const dKey = dayKeyUtc(at);
  if (!current.daily[dKey]) current.daily[dKey] = emptyBucket();
  const dBucket = current.daily[dKey];

  const field = normalizedSource === 'bridge'
    ? (isSuccess ? 'bridgeSuccess' : 'bridgeFailed')
    : (isSuccess ? 'poolSuccess' : 'poolFailed');

  hBucket[field] += 1;
  dBucket[field] += 1;

  if (provider) {
    if (!current.totals.providers) current.totals.providers = {};
    if (!hBucket.providers) hBucket.providers = {};
    if (!dBucket.providers) dBucket.providers = {};
    bumpProviderCounter(current.totals.providers, provider, isSuccess);
    bumpProviderCounter(hBucket.providers, provider, isSuccess);
    bumpProviderCounter(dBucket.providers, provider, isSuccess);
  }

  pruneMap(current.hourly, MAX_HOURLY_BUCKETS);
  pruneMap(current.daily, MAX_DAILY_BUCKETS);
  scheduleFlush();
}

/**
 * Record a provider-level attempt outcome (e.g. fastdl, igram, anonyig, graphql, private_api)
 * without double-counting the top-level bridge/pool request total.
 * @param {{ provider: string, success: boolean, at?: Date }} entry
 */
function recordProviderOutcome({ provider, success, at = new Date() }) {
  if (!provider) return;
  const isSuccess = Boolean(success);
  const current = ensureLoaded();

  if (!current.totals.providers) current.totals.providers = {};
  bumpProviderCounter(current.totals.providers, provider, isSuccess);

  const hKey = hourKeyUtc(at);
  if (!current.hourly[hKey]) current.hourly[hKey] = emptyBucket();
  if (!current.hourly[hKey].providers) current.hourly[hKey].providers = {};
  bumpProviderCounter(current.hourly[hKey].providers, provider, isSuccess);

  const dKey = dayKeyUtc(at);
  if (!current.daily[dKey]) current.daily[dKey] = emptyBucket();
  if (!current.daily[dKey].providers) current.daily[dKey].providers = {};
  bumpProviderCounter(current.daily[dKey].providers, provider, isSuccess);

  pruneMap(current.hourly, MAX_HOURLY_BUCKETS);
  pruneMap(current.daily, MAX_DAILY_BUCKETS);
  scheduleFlush();
}

function summarizePair(success, failed) {
  const s = Number(success) || 0;
  const f = Number(failed) || 0;
  const total = s + f;
  const successRate = total > 0 ? Math.round((s / total) * 1000) / 10 : 0;
  const failRate = total > 0 ? Math.round((f / total) * 1000) / 10 : 0;
  return { total, success: s, failed: f, successRate, failRate };
}

function formatDayLabel(dayKey) {
  const dayNum = dayKey.slice(8, 10);
  const monthIdx = Math.max(0, Math.min(11, Number.parseInt(dayKey.slice(5, 7), 10) - 1));
  return `${dayNum} ${MONTHS[monthIdx]}`;
}

function buildHourlySeries(now, hours = 24) {
  const current = ensureLoaded();
  const points = [];
  for (let i = hours - 1; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 3600 * 1000);
    const key = hourKeyUtc(d);
    const b = current.hourly[key] || emptyBucket();
    const bs = Number(b.bridgeSuccess) || 0;
    const bf = Number(b.bridgeFailed) || 0;
    const ps = Number(b.poolSuccess) || 0;
    const pf = Number(b.poolFailed) || 0;
    points.push({
      key,
      label: `${key.slice(11, 13)}:00`,
      bridgeSuccess: bs,
      bridgeFailed: bf,
      poolSuccess: ps,
      poolFailed: pf,
      totalSuccess: bs + ps,
      totalFailed: bf + pf,
      providers: b.providers || {},
    });
  }
  return points;
}

function buildDailySeriesForKeys(dayKeys) {
  const current = ensureLoaded();
  return dayKeys.map((key) => {
    const b = current.daily[key] || emptyBucket();
    const bs = Number(b.bridgeSuccess) || 0;
    const bf = Number(b.bridgeFailed) || 0;
    const ps = Number(b.poolSuccess) || 0;
    const pf = Number(b.poolFailed) || 0;
    return {
      key,
      label: formatDayLabel(key),
      bridgeSuccess: bs,
      bridgeFailed: bf,
      poolSuccess: ps,
      poolFailed: pf,
      totalSuccess: bs + ps,
      totalFailed: bf + pf,
      providers: b.providers || {},
    };
  });
}

function buildDailySeries(now, days = 7) {
  const keys = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 86400 * 1000);
    keys.push(dayKeyUtc(d));
  }
  return buildDailySeriesForKeys(keys);
}

function parseIsoDay(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const d = new Date(`${trimmed}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

function buildCustomDayKeys(fromStr, toStr, now) {
  let start = parseIsoDay(fromStr);
  let end = parseIsoDay(toStr);
  const today = parseIsoDay(dayKeyUtc(now));
  if (!start && !end) return null;
  if (!start) start = new Date(end.getTime() - 6 * 86400 * 1000);
  if (!end) end = today;
  if (start > end) {
    const tmp = start;
    start = end;
    end = tmp;
  }
  const keys = [];
  for (let cur = new Date(start.getTime()); cur <= end && keys.length < MAX_DAILY_BUCKETS; cur = new Date(cur.getTime() + 86400 * 1000)) {
    keys.push(dayKeyUtc(cur));
  }
  return keys;
}

function buildProviderSummaries(providersMap) {
  const seen = new Set();
  const list = [];

  for (const { key, label } of KNOWN_PROVIDERS) {
    seen.add(key);
    const entry = providersMap?.[key] || { success: 0, failed: 0 };
    list.push({
      key,
      label,
      ...summarizePair(entry.success, entry.failed),
    });
  }

  if (providersMap && typeof providersMap === 'object') {
    for (const key of Object.keys(providersMap).sort()) {
      if (seen.has(key)) continue;
      const entry = providersMap[key] || { success: 0, failed: 0 };
      list.push({
        key,
        label: key,
        ...summarizePair(entry.success, entry.failed),
      });
    }
  }

  return list;
}

function aggregateSeries(series) {
  let bs = 0;
  let bf = 0;
  let ps = 0;
  let pf = 0;
  const providers = {};

  for (const point of series) {
    bs += Number(point.bridgeSuccess) || 0;
    bf += Number(point.bridgeFailed) || 0;
    ps += Number(point.poolSuccess) || 0;
    pf += Number(point.poolFailed) || 0;

    if (point.providers && typeof point.providers === 'object') {
      for (const [k, v] of Object.entries(point.providers)) {
        if (!providers[k]) providers[k] = { success: 0, failed: 0 };
        providers[k].success += Number(v?.success) || 0;
        providers[k].failed += Number(v?.failed) || 0;
      }
    }
  }

  return {
    bridge: summarizePair(bs, bf),
    pool: summarizePair(ps, pf),
    overall: summarizePair(bs + ps, bf + pf),
    providers: buildProviderSummaries(providers),
  };
}

function stripProvidersFromSeries(series) {
  return series.map(({ providers: _p, ...rest }) => rest);
}

function getStats({ range = 'all', from = null, to = null, now = new Date() } = {}) {
  const current = ensureLoaded();
  const normalizedRange = String(range || 'all').trim().toLowerCase();

  const hourly = buildHourlySeries(now, 24);
  const daily7 = buildDailySeries(now, 7);
  const daily30 = buildDailySeries(now, 30);

  let activeRange = normalizedRange;
  let activeSeries = daily7;
  let summary;
  let resolvedFrom = from ? dayKeyUtc(parseIsoDay(from) || now) : null;
  let resolvedTo = to ? dayKeyUtc(parseIsoDay(to) || now) : null;

  const customKeys = (normalizedRange === 'custom' || from || to)
    ? buildCustomDayKeys(from, to, now)
    : null;

  if (customKeys && customKeys.length > 0) {
    activeRange = 'custom';
    activeSeries = buildDailySeriesForKeys(customKeys);
    summary = aggregateSeries(activeSeries);
    resolvedFrom = customKeys[0];
    resolvedTo = customKeys[customKeys.length - 1];
  } else if (normalizedRange === '24h') {
    activeSeries = hourly;
    summary = aggregateSeries(hourly);
  } else if (normalizedRange === '7d') {
    activeSeries = daily7;
    summary = aggregateSeries(daily7);
  } else if (normalizedRange === '30d') {
    activeSeries = daily30;
    summary = aggregateSeries(daily30);
  } else {
    activeRange = 'all';
    const bridge = summarizePair(current.totals.bridge.success, current.totals.bridge.failed);
    const pool = summarizePair(current.totals.pool.success, current.totals.pool.failed);
    const overall = summarizePair(bridge.success + pool.success, bridge.failed + pool.failed);
    const providers = buildProviderSummaries(current.totals.providers);
    summary = { bridge, pool, overall, providers };
    activeSeries = daily7;
  }

  return {
    generatedAt: now.toISOString(),
    range: activeRange,
    from: resolvedFrom,
    to: resolvedTo,
    overall: summary.overall,
    bridge: summary.bridge,
    pool: summary.pool,
    providers: summary.providers,
    series: stripProvidersFromSeries(activeSeries),
    hourly: stripProvidersFromSeries(hourly),
    daily: stripProvidersFromSeries(daily7),
  };
}

function resetStatsForTests() {
  state = emptyState();
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

module.exports = {
  recordRequest,
  recordProviderOutcome,
  getStats,
  flushToDisk,
  resetStatsForTests,
  KNOWN_PROVIDERS,
  STATS_FILE,
};
