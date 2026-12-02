'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  recordRequest,
  getStats,
  resetStatsForTests,
} = require('./requestStatsStore');

test('requestStatsStore aggregates bridge and pool totals, percentages, and time series', () => {
  resetStatsForTests();
  const base = new Date('2026-12-02T12:00:00.000Z');

  recordRequest({ source: 'bridge', success: true, at: base });
  recordRequest({ source: 'bridge', success: true, at: base });
  recordRequest({ source: 'bridge', success: false, at: base });
  recordRequest({ source: 'pool', success: true, at: base });
  recordRequest({ source: 'pool', success: false, at: base });

  const stats = getStats(base);

  assert.equal(stats.bridge.total, 3);
  assert.equal(stats.bridge.success, 2);
  assert.equal(stats.bridge.failed, 1);
  assert.equal(stats.bridge.successRate, 66.7);
  assert.equal(stats.bridge.failRate, 33.3);

  assert.equal(stats.pool.total, 2);
  assert.equal(stats.pool.success, 1);
  assert.equal(stats.pool.failed, 1);
  assert.equal(stats.pool.successRate, 50);
  assert.equal(stats.pool.failRate, 50);

  assert.equal(stats.overall.total, 5);
  assert.equal(stats.overall.success, 3);
  assert.equal(stats.overall.failed, 2);
  assert.equal(stats.overall.successRate, 60);
  assert.equal(stats.overall.failRate, 40);

  assert.equal(stats.hourly.length, 24);
  const lastHour = stats.hourly[stats.hourly.length - 1];
  assert.equal(lastHour.key, '2026-12-02T12');
  assert.equal(lastHour.bridgeSuccess, 2);
  assert.equal(lastHour.bridgeFailed, 1);
  assert.equal(lastHour.poolSuccess, 1);
  assert.equal(lastHour.poolFailed, 1);

  assert.equal(stats.daily.length, 7);
  const lastDay = stats.daily[stats.daily.length - 1];
  assert.equal(lastDay.key, '2026-12-02');
  assert.equal(lastDay.totalSuccess, 3);
  assert.equal(lastDay.totalFailed, 2);

  resetStatsForTests();
});
