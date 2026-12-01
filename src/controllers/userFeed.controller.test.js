'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const poolStore = require('../store/poolStore');
const instagramService = require('../services/instagram.service');
const graphqlService = require('../graphql/service');
const feedFallbackService = require('../services/feedFallback.service');
const proxyCheckService = require('../services/proxyCheck');
const exceptionUsers = require('../store/exceptionUserStore');

function makeRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    locals: {},
    setHeader(k, v) { headers[k] = v; },
    getHeader(k) { return headers[k]; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  return res;
}

test('poolStore.accountFromSession with skipPoolProxy prevents resolveAccount from attaching a pool proxy', () => {
  const origNextProxy = poolStore.nextProxy;
  try {
    poolStore.nextProxy = () => ({ host: '1.2.3.4', port: 8080 });
    const directAccount = poolStore.accountFromSession(
      { sessionid: '12345%3Aabc' },
      null,
      { skipPoolProxy: true }
    );
    const resolved = poolStore.resolveAccount(directAccount);
    assert.equal(resolved.accountBaseModel?.accountProxy, undefined);
    assert.equal(resolved.cookies.length, 1);
  } finally {
    poolStore.nextProxy = origNextProxy;
  }
});

test('postUserFeed falls back to active pool session directly when all bridge devices are offline and pool proxies fail', async () => {
  const prevMode = process.env.FEED_SOURCE_MODE;
  const prevUrl = process.env.FEEDPILOT_BRIDGE_URL;
  const prevKey = process.env.FEEDPILOT_BRIDGE_KEY;
  const origFetch = global.fetch;

  const origListSessions = poolStore.listSessions;
  const origNextSession = poolStore.nextSession;
  const origListProxies = poolStore.listProxies;
  const origNextProxy = poolStore.nextProxy;
  const origCheckProxy = proxyCheckService.checkProxy;
  const origFetchFromGraphQL = graphqlService.fetchFromGraphQL;
  const origGetUserFeed = instagramService.getUserFeed;
  const origGetFallbackFeed = feedFallbackService.getFallbackFeed;
  const origExceptionHas = exceptionUsers.has;

  try {
    process.env.FEED_SOURCE_MODE = 'bridge_then_pool';
    process.env.FEEDPILOT_BRIDGE_URL = 'http://localhost:5000';
    process.env.FEEDPILOT_BRIDGE_KEY = 'test-key';

    // All devices offline on FeedPilot bridge
    global.fetch = async () => ({
      ok: false,
      status: 503,
      json: async () => ({ code: 'NO_ACTIVE_DEVICE', message: 'All devices offline' }),
    });

    exceptionUsers.has = async () => false;

    const sessions = [
      { id: 'stale-1', sessionid: '111%3Astale' },
      { id: 'active-2', sessionid: '222%3Aactive' },
    ];
    let idx = 0;
    poolStore.listSessions = () => sessions.map((s) => ({ id: s.id }));
    poolStore.nextSession = () => {
      const s = sessions[idx % sessions.length];
      idx += 1;
      return s;
    };
    poolStore.listProxies = () => [{ id: 'dead-proxy' }];
    poolStore.nextProxy = () => ({ host: '10.0.0.1', port: 9999 });
    proxyCheckService.checkProxy = async () => ({ ok: false, igReachable: false, ms: 50 });

    // Primary GraphQL + stale session fail; active-2 without proxy succeeds
    graphqlService.fetchFromGraphQL = async () => {
      throw new Error('GraphQL failed via dead proxy');
    };
    instagramService.getUserFeed = async (account) => {
      const sessCookie = account?.cookies?.find((c) => c.name === 'sessionid')?.value;
      const hasProxy = Boolean(account?.accountBaseModel?.accountProxy?.proxyIp);
      if (sessCookie === '222%3Aactive' && !hasProxy) {
        return {
          status: 'ok',
          source: 'instagram',
          data: {
            user: {
              id: '999',
              username: 'target_user',
              is_private: false,
              edge_followed_by: { count: 100 },
              edge_follow: { count: 50 },
              edge_owner_to_timeline_media: {
                count: 1,
                edges: [{ node: { id: 'post1' } }],
              },
            },
          },
        };
      }
      throw Object.assign(new Error('Request failed with status 401'), { status: 401 });
    };
    feedFallbackService.getFallbackFeed = async () => {
      throw new Error('All fallback feed providers failed.');
    };

    // Require controller after patching exported service methods? Controller destructured
    // at load time, so require fresh copy with cache cleared for clean isolation.
    delete require.cache[require.resolve('./userFeed.controller')];
    const { postUserFeed } = require('./userFeed.controller');

    const req = { params: { userId: 'target_user' }, query: {}, body: {}, headers: {} };
    const res = makeRes();
    let nextErr = null;
    await postUserFeed(req, res, (err) => { nextErr = err; });

    assert.equal(nextErr, null);
    assert.equal(res.statusCode, 200);
    assert.equal(res.getHeader('X-FeedPilot-Bridge'), 'FALLBACK');
    assert.equal(res.body.data.user.edge_owner_to_timeline_media.edges.length, 1);
  } finally {
    delete require.cache[require.resolve('./userFeed.controller')];
    if (prevMode === undefined) delete process.env.FEED_SOURCE_MODE;
    else process.env.FEED_SOURCE_MODE = prevMode;
    if (prevUrl === undefined) delete process.env.FEEDPILOT_BRIDGE_URL;
    else process.env.FEEDPILOT_BRIDGE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.FEEDPILOT_BRIDGE_KEY;
    else process.env.FEEDPILOT_BRIDGE_KEY = prevKey;

    global.fetch = origFetch;
    poolStore.listSessions = origListSessions;
    poolStore.nextSession = origNextSession;
    poolStore.listProxies = origListProxies;
    poolStore.nextProxy = origNextProxy;
    proxyCheckService.checkProxy = origCheckProxy;
    graphqlService.fetchFromGraphQL = origFetchFromGraphQL;
    instagramService.getUserFeed = origGetUserFeed;
    feedFallbackService.getFallbackFeed = origGetFallbackFeed;
    exceptionUsers.has = origExceptionHas;
  }
});
