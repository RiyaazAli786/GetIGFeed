'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  recordRequest,
  recordProviderOutcome,
  getStats,
  resetStatsForTests,
} = require('./requestStatsStore');

test('requestStatsStore aggregates bridge, pool, third-party providers, and date-range filters', () => {
  resetStatsForTests();
  const base = new Date('2026-12-02T12:00:00.000Z');
  const fiveDaysAgo = new Date('2026-11-27T12:00:00.000Z');
  const twentyDaysAgo = new Date('2026-11-12T12:00:00.000Z');

  recordRequest({ source: 'bridge', provider: 'bridge', success: true, at: base });
  recordRequest({ source: 'bridge', provider: 'bridge', success: true, at: base });
  recordRequest({ source: 'bridge', provider: 'bridge', success: false, at: base });
  recordRequest({ source: 'pool', success: true, at: base });
  recordProviderOutcome({ provider: 'fastdl', success: false, at: base });
  recordProviderOutcome({ provider: 'igram', success: true, at: base });
  recordRequest({ source: 'pool', success: false, at: fiveDaysAgo });
  recordProviderOutcome({ provider: 'anonyig', success: false, at: fiveDaysAgo });
  recordRequest({ source: 'pool', success: true, at: twentyDaysAgo });
  recordProviderOutcome({ provider: 'graphql', success: true, at: twentyDaysAgo });

  const allStats = getStats({ range: 'all', now: base });
  assert.equal(allStats.overall.total, 6);
  assert.equal(allStats.bridge.total, 3);
  assert.equal(allStats.pool.total, 3);

  const fastdlAll = allStats.providers.find((p) => p.key === 'fastdl');
  const igramAll = allStats.providers.find((p) => p.key === 'igram');
  const anonyigAll = allStats.providers.find((p) => p.key === 'anonyig');
  assert.equal(fastdlAll.failed, 1);
  assert.equal(igramAll.success, 1);
  assert.equal(anonyigAll.failed, 1);

  const weekStats = getStats({ range: '7d', now: base });
  assert.equal(weekStats.range, '7d');
  assert.equal(weekStats.overall.total, 5);
  assert.equal(weekStats.series.length, 7);

  const monthStats = getStats({ range: '30d', now: base });
  assert.equal(monthStats.range, '30d');
  assert.equal(monthStats.overall.total, 6);
  assert.equal(monthStats.series.length, 30);

  const customStats = getStats({ range: 'custom', from: '2026-11-27', to: '2026-11-27', now: base });
  assert.equal(customStats.range, 'custom');
  assert.equal(customStats.from, '2026-11-27');
  assert.equal(customStats.to, '2026-11-27');
  assert.equal(customStats.overall.total, 1);
  assert.equal(customStats.pool.failed, 1);
  assert.equal(customStats.providers.find((p) => p.key === 'anonyig').failed, 1);

  resetStatsForTests();
});
