'use strict';

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data');
const STATS_FILE = path.join(DATA_DIR, 'request-stats.json');

const MAX_HOURLY_BUCKETS = 48;
const MAX_DAILY_BUCKETS = 30;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function emptyState() {
  return {
    totals: {
      bridge: { success: 0, failed: 0 },
      pool: { success: 0, failed: 0 },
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

/**
 * Record one bridge or pool request outcome.
 * @param {{ source: 'bridge' | 'pool', success: boolean, at?: Date }} entry
 */
function recordRequest({ source, success, at = new Date() }) {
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
    });
  }
  return points;
}

function buildDailySeries(now, days = 7) {
  const current = ensureLoaded();
  const points = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 86400 * 1000);
    const key = dayKeyUtc(d);
    const b = current.daily[key] || emptyBucket();
    const bs = Number(b.bridgeSuccess) || 0;
    const bf = Number(b.bridgeFailed) || 0;
    const ps = Number(b.poolSuccess) || 0;
    const pf = Number(b.poolFailed) || 0;
    const dayNum = key.slice(8, 10);
    const monthIdx = Math.max(0, Math.min(11, Number.parseInt(key.slice(5, 7), 10) - 1));
    points.push({
      key,
      label: `${dayNum} ${MONTHS[monthIdx]}`,
      bridgeSuccess: bs,
      bridgeFailed: bf,
      poolSuccess: ps,
      poolFailed: pf,
      totalSuccess: bs + ps,
      totalFailed: bf + pf,
    });
  }
  return points;
}

function getStats(now = new Date()) {
  const current = ensureLoaded();
  const bridge = summarizePair(current.totals.bridge.success, current.totals.bridge.failed);
  const pool = summarizePair(current.totals.pool.success, current.totals.pool.failed);
  const overall = summarizePair(bridge.success + pool.success, bridge.failed + pool.failed);

  return {
    generatedAt: now.toISOString(),
    overall,
    bridge,
    pool,
    hourly: buildHourlySeries(now, 24),
    daily: buildDailySeries(now, 7),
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
  getStats,
  flushToDisk,
  resetStatsForTests,
  STATS_FILE,
};
