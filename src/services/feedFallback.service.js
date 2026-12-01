'use strict';

const anonyig = require('../anonyig/service');
const fastdl = require('../fastdl/service');
const igram = require('../igram/service');
const graphql = require('../graphql/service');
const poolStore = require('../store/poolStore');
const { fetchViaFeedPilotBridge } = require('./feedPilotBridge.service');
const { mapFeedPilotBridgeResponse } = require('../utils/mapFeedPilotBridgeResponse');
const { isPrivateProfileResult } = require('../utils/helpers');

const PROVIDERS = {
  graphql: (username, opts) => graphql.fetchFromGraphQL(username, {
    first: opts.first || opts.count || 12,
    after: opts.after || opts.endCursor,
    useProxy: false,
    includeStories: Boolean(opts.includeStories),
    includeHighlightDetails: opts.includeHighlightDetails !== false,
    highlightDetailLimit: opts.highlightDetailLimit,
  }),
  igram: (username, opts) => igram.getConvertedFeed(username, opts),
  anonyig: (username, opts) => anonyig.getConvertedFeed(username, opts),
  fastdl: (username, opts) => fastdl.getConvertedFeed(username, opts),
  bridge: async (username, opts) => {
    const res = await fetchViaFeedPilotBridge({
      username,
      limit: opts.first || opts.count || 12,
      includeStories: Boolean(opts.includeStories),
    });
    if (!res.ok) {
      const err = new Error(res.message || 'FeedPilot bridge failed.');
      err.status = res.status || 502;
      err.code = res.code;
      throw err;
    }
    return mapFeedPilotBridgeResponse(res.data, res.bridge);
  },
  feedpilot: (username, opts) => PROVIDERS.bridge(username, opts),
};
// GraphQL can reuse a valid pool session; FastDL then provides the first
// sessionless fallback, followed by IGram, and AnonyIG at last in sequence.
const DEFAULT_PROVIDERS = ['graphql', 'fastdl', 'igram', 'anonyig'];
const WORKER_PROVIDERS = ['anonyig', 'fastdl'];
let workerProviderCursor = 0;

function normalizeUsername(value) {
  const raw = String(value || '').trim();
  if (!raw || /^\d+$/.test(raw)) return null;
  try {
    const url = raw.startsWith('http://') || raw.startsWith('https://')
      ? new URL(raw)
      : null;
    if (url && /(^|\.)instagram\.com$/i.test(url.hostname)) {
      return decodeURIComponent(url.pathname.split('/').filter(Boolean)[0] || '').replace(/^@/, '');
    }
  } catch {
    // Fall through to raw handle normalization.
  }
  const username = raw.replace(/^@/, '').split(/[/?#]/)[0].trim();
  return /^[A-Za-z0-9._]{1,30}$/.test(username) ? username : null;
}

function providerList(value = process.env.FEED_FALLBACK_PROVIDERS) {
  const source = value == null || (typeof value === 'string' && value.trim() === '')
    ? DEFAULT_PROVIDERS
    : (Array.isArray(value) ? value : String(value).split(','));
  const names = source
    .map((name) => String(name).trim().toLowerCase())
    .filter(Boolean);
  return names.filter((name, index) => PROVIDERS[name] && names.indexOf(name) === index);
}

function orderedProviders(value = process.env.FEED_FALLBACK_PROVIDERS, { rotate = false, exclude = [] } = {}) {
  let providers = providerList(value);
  if (Array.isArray(exclude) && exclude.length) {
    const excludeSet = new Set(exclude.map((e) => String(e).trim().toLowerCase()));
    providers = providers.filter((p) => !excludeSet.has(p));
  }
  if (!rotate) return providers;

  const nonWorkers = providers.filter((provider) => !WORKER_PROVIDERS.includes(provider));
  const workers = WORKER_PROVIDERS.filter((provider) => providers.includes(provider));

  if (workers.length < 2) return providers;

  const firstWorker = workerProviderCursor % workers.length;
  workerProviderCursor = (workerProviderCursor + 1) % workers.length;
  return [
    ...nonWorkers,
    ...workers.slice(firstWorker),
    ...workers.slice(0, firstWorker),
  ];
}

function edgesOf(result) {
  return result?.data?.user?.edge_owner_to_timeline_media?.edges || [];
}

function hasFeedItems(result) {
  return edgesOf(result).length > 0 || isPrivateProfileResult(result);
}

function workerFallbackProxy(opts = {}) {
  if (opts.proxy !== undefined) return opts.proxy;
  return poolStore.nextProxy() || undefined;
}

function providerOptions(provider, opts = {}) {
  const options = {
    pages: opts.pages || 1,
    first: opts.first || opts.count || 12,
    after: opts.after || opts.endCursor,
    includeStories: Boolean(opts.includeStories),
    includeHighlightDetails: opts.includeHighlightDetails !== false,
    highlightDetailLimit: opts.highlightDetailLimit,
  };

  if (provider === 'anonyig' || provider === 'fastdl' || provider === 'igram') {
    const proxy = workerFallbackProxy(opts);
    if (proxy !== undefined) {
      options.proxy = proxy;
      options.proxySource = opts.proxy !== undefined ? 'provided' : 'pool';
    }
  }

  return options;
}

function shouldFallbackForPrivateResult(result) {
  if (!result || edgesOf(result).length > 0 || isPrivateProfileResult(result)) return false;
  const message = String(result.error || result.errors?.feed || '').toLowerCase();
  return /\b401\b|unauthori[sz]ed|login required|challenge|required|flagged .*spam/.test(message);
}

function shouldFallbackForError(err) {
  const status = err?.status || err?.statusCode || err?.response?.status;
  if (status === 401) return true;
  const message = String(err?.message || '').toLowerCase();
  return /\b401\b|unauthori[sz]ed|login required|challenge|required|flagged .*spam/.test(message);
}

async function getFallbackFeed(userId, opts = {}) {
  const username = normalizeUsername(userId);
  if (!username) {
    const err = new Error('Fallback feed providers need a public Instagram username.');
    err.status = 400;
    throw err;
  }

  const failures = [];
  const exclude = [
    ...(opts.excludeProviders || []),
    ...(opts.failedSource ? [opts.failedSource] : []),
  ];
  for (const provider of orderedProviders(opts.providers, { rotate: Boolean(opts.rotate), exclude })) {
    try {
      const attemptOptions = providerOptions(provider, opts);
      const result = await PROVIDERS[provider](username, attemptOptions);
      if (!hasFeedItems(result)) {
        failures.push({
          provider,
          status: result?.status || null,
          error: 'Provider returned an empty feed.',
        });
        continue;
      }
      return {
        ...result,
        source: result.source || provider,
        fallback: {
          used: true,
          provider,
          failedSource: opts.failedSource || null,
          triggerReason: opts.reason || null,
          // Kept for older clients; this is why fallback started, not the
          // selected provider's own error.
          reason: opts.reason || null,
          proxy: attemptOptions.proxy ? attemptOptions.proxySource : null,
          failures,
        },
      };
    } catch (err) {
      failures.push({
        provider,
        status: err.status || err.statusCode || err.response?.status || null,
        error: err.message,
      });
    }
  }

  const err = new Error('All fallback feed providers failed.');
  err.status = 502;
  err.failures = failures;
  throw err;
}

module.exports = {
  getFallbackFeed,
  shouldFallbackForPrivateResult,
  shouldFallbackForError,
  normalizeUsername,
  providerList,
  orderedProviders,
};
