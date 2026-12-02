'use strict';

const { getUserFeed } = require('../services/instagram.service');
const { fetchFromGraphQL } = require('../graphql/service');
const {
  getFallbackFeed,
  shouldFallbackForPrivateResult,
  shouldFallbackForError,
} = require('../services/feedFallback.service');
const { checkProxy } = require('../services/proxyCheck');
const poolStore = require('../store/poolStore');
const exceptionUsers = require('../store/exceptionUserStore');
const { logFeed, logFeedAsync } = require('../store/feedLog');
const { recordRequest, recordProviderOutcome } = require('../store/requestStatsStore');
const { setFeedResolution } = require('../utils/feedResolution');
const {
  bridgeMode,
  fetchViaFeedPilotBridge,
  sanitizeBridgeUsername,
} = require('../services/feedPilotBridge.service');
const { mapFeedPilotBridgeResponse } = require('../utils/mapFeedPilotBridgeResponse');
const { isPrivateProfileResult } = require('../utils/helpers');


const flag = (value, fallback = true) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return !['false', '0', 'no', 'off'].includes(String(value).trim().toLowerCase());
};

/** Apply per-request IGram/hub switches without bypassing configured provider order. */
function fallbackProviders({ igramFallback, hubFallback }) {
  const configured = process.env.FEED_FALLBACK_PROVIDERS || 'graphql,fastdl,igram,anonyig';
  return configured
    .split(',')
    .map((provider) => provider.trim().toLowerCase())
    .filter(Boolean)
    .filter((provider) => provider !== 'igram' || flag(igramFallback, process.env.USER_FEED_IGRAM_FALLBACK !== 'false'))
    .filter((provider) => !['anonyig', 'fastdl'].includes(provider) || flag(hubFallback, process.env.USER_FEED_HUB_FALLBACK !== 'false'));
}

function hasProxy(account) {
  return Boolean(account?.accountBaseModel?.accountProxy?.proxyIp);
}

function accountWithProxy(account, proxySecret) {
  return {
    ...(account || {}),
    accountBaseModel: {
      ...(account?.accountBaseModel || {}),
      accountProxy: {
        proxyIp: proxySecret.host,
        proxyPort: proxySecret.port,
        proxyUsername: proxySecret.username || '',
        proxyPassword: proxySecret.password || '',
      },
    },
  };
}

function hasResolvedFeed(result) {
  const edges = result?.data?.user?.edge_owner_to_timeline_media?.edges || [];
  return edges.length > 0 || isPrivateProfileResult(result);
}

/**
 * Collect up to `maxCount` distinct decrypted sessions from the pool.
 * Returns `[]` if the pool has no decryptable sessions.
 */
function samplePoolSessions(maxCount = 5) {
  const total = poolStore.listSessions().length;
  const limit = Math.min(total, maxCount);
  const seen = new Set();
  const sessions = [];
  for (let i = 0; i < limit; i += 1) {
    const session = poolStore.nextSession();
    if (!session) break;
    if (session.id && seen.has(session.id)) continue;
    if (session.id) seen.add(session.id);
    sessions.push(session);
  }
  return sessions;
}

/**
 * Retry a feed lookup across active pool sessions (with a validated pool proxy
 * when available, or directly without a pool proxy so dead proxies don't block
 * active sessions).
 */
async function tryPoolSessionRetries({
  userId,
  feedOptions,
  account,
  initialHadProxy,
  retryReason,
  firstCount,
  numericUserId,
  skipBridge,
  tryGraphQL = false,
}) {
  const validProxy = await nextValidPoolProxy();
  const buildProxyMeta = (replaced) => ({
    used: true,
    reason: retryReason,
    proxy: validProxy
      ? {
          source: 'pool',
          valid: true,
          exitIp: validProxy.check.ip,
          ms: validProxy.check.ms,
          replacedExistingProxy: replaced,
        }
      : { source: 'direct', valid: false, replacedExistingProxy: replaced },
  });

  if (account) {
    if (!validProxy) return null;
    try {
      const proxyAccount = accountWithProxy(account, validProxy.proxy);
      const res = await getUserFeed(proxyAccount, userId, feedOptions);
      if (res && typeof res === 'object') {
        res.private_retry = buildProxyMeta(initialHadProxy);
      }
      return res;
    } catch {
      return null;
    }
  }

  const sessions = samplePoolSessions(5);
  for (const session of sessions) {
    const candidates = validProxy
      ? [
          poolStore.accountFromSession(session, validProxy.proxy),
          poolStore.accountFromSession(session, null, { skipPoolProxy: true }),
        ]
      : [poolStore.accountFromSession(session, null, { skipPoolProxy: true })];

    for (const candidateAccount of candidates) {
      if (!candidateAccount) continue;
      if (tryGraphQL) {
        try {
          const gqlRes = await fetchFromGraphQL(userId, {
            first: firstCount,
            after: feedOptions.maxId,
            account: candidateAccount,
            useProxy: Boolean(candidateAccount.accountBaseModel?.accountProxy),
            includeStories: feedOptions.includeStories,
            includeHighlightDetails: feedOptions.includeHighlightDetails,
            highlightDetailLimit: feedOptions.highlightDetailLimit,
            numericUserId,
            skipBridge,
          });
          if (hasResolvedFeed(gqlRes) && !shouldFallbackForPrivateResult(gqlRes)) {
            gqlRes.private_retry = buildProxyMeta(initialHadProxy);
            return gqlRes;
          }
        } catch {
          // Try Private API with this session next.
        }
      }

      try {
        const res = await getUserFeed(candidateAccount, userId, feedOptions);
        if (hasResolvedFeed(res) && !shouldFallbackForPrivateResult(res)) {
          if (res && typeof res === 'object') {
            res.private_retry = buildProxyMeta(initialHadProxy);
          }
          return res;
        }
      } catch {
        // Continue to next candidate/session.
      }
    }
  }

  return null;
}

async function nextValidPoolProxy() {
  const count = poolStore.listProxies().length;
  const checked = new Set();
  for (let i = 0; i < count; i += 1) {
    const proxySecret = poolStore.nextProxy();
    if (!proxySecret) break;
    const key = `${proxySecret.host}:${proxySecret.port}:${proxySecret.username || ''}`;
    if (checked.has(key)) continue;
    checked.add(key);

    const result = await checkProxy(proxySecret);
    if (result.ok && result.igReachable) {
      return {
        proxy: proxySecret,
        check: {
          ok: true,
          igReachable: true,
          ip: result.ip || null,
          ms: result.ms,
        },
      };
    }
  }
  return null;
}

/**
 * POST /api/user-feed
 *
 * You do NOT need a full dominatorAccount. Provide whichever you have:
 *
 * Body:
 * {
 *   "userId": "7425066841",        // required
 *
 *   // --- pick ONE auth source (or none, to use the stored pool) ---
 *   "authToken": "<sessionid>",    // just an auth token
 *   "proxy": "ip:port:user:pass",  // string or object; optional
 *   "csrfToken": "...",            // optional, pairs with authToken
 *   // or:
 *   "dominatorAccount": { ... },   // full account object (legacy)
 *
 *   "maxId": null,                 // optional
 *   "minTimestamp": null,          // optional passthrough
 *   "isNewBrowser": false,         // optional passthrough
 *
 *   // --- stories & highlights (merged into the same response) ---
 *   "includeStories": true,          // default from FEED_INCLUDE_STORIES
 *   "includeHighlightDetails": true, // expand each highlight bubble
 *   "highlightDetailLimit": 10       // 0 = every highlight
 * }
 *
 * Resolution order for auth/proxy:
 *   dominatorAccount → { authToken, proxy } → encrypted pool (round-robin).
 *
 * Works as POST (JSON body) or GET (query string / `:userId` path param). For
 * GET, params come from the URL, e.g.
 *   GET /api/user-feed?userId=123&proxy=ip:port
 *   GET /api/user-feed/123
 * Complex values (a full dominatorAccount, a proxy object) require POST.
 */
async function postUserFeed(req, res, next) {
  try {
    // Merge sources so one handler serves GET and POST. Body wins over query,
    // query over path params.
    const src = { ...(req.params || {}), ...(req.query || {}), ...(req.body || {}) };
    const {
      dominatorAccount,
      authToken,
      sessionid,
      token,
      csrfToken,
      proxy,
      userId,
      maxId,
      max_id,
      minTimestamp = null,
      isNewBrowser = false,
      includeStories,
      includeStory,
      include_stories,
      include_story,
      includeStoriesAndHighlights,
      includeStoryHighlights,
      stories,
      story,
      includeHighlightDetails,
      highlightDetailLimit,
      igramFallback,
      useIgramFallback,
      hubFallback,
      useHubFallback,
    } = src;
    const feedMaxId = maxId ?? max_id ?? null;

    // Only send includeStories = true when URL parameter or request explicitly sets it to true
    // (e.g. ?includeStory=true, ?includeStories=true, ?include_story=true, ?story=true, ?stories=true, ?includeStory=1)
    const storyParamRaw =
      req.query?.includeStory ??
      req.query?.includeStories ??
      req.query?.include_story ??
      req.query?.include_stories ??
      req.query?.story ??
      req.query?.stories ??
      req.query?.includeStoriesAndHighlights ??
      req.query?.includeStoryHighlights ??
      req.params?.includeStory ??
      req.params?.includeStories ??
      includeStory ??
      includeStories ??
      include_story ??
      include_stories ??
      story ??
      stories ??
      includeStoriesAndHighlights ??
      includeStoryHighlights;

    const shouldIncludeStories =
      storyParamRaw === true ||
      String(storyParamRaw).trim().toLowerCase() === 'true' ||
      String(storyParamRaw).trim() === '1';

    const resolvedIncludeStories = shouldIncludeStories;

    if (!userId) {
      return res
        .status(400)
        .json({ success: false, error: 'userId is required.' });
    }

    const isNumericId = /^\d+$/.test(String(userId).trim());
    const rawUsername =
      src.username ||
      src.handle ||
      (!isNumericId ? userId : undefined);
    const resolvedUsername = sanitizeBridgeUsername(rawUsername);
    const resolvedUserId = isNumericId
      ? String(userId).trim()
      : (src.numericUserId || src.userIdNumeric || undefined);

    const exceptionUser = await exceptionUsers.has(resolvedUsername || userId);
    const feedSourceMode = exceptionUser ? 'bridge_then_pool' : bridgeMode();
    let bridgeResult = null;
    if (feedSourceMode !== 'pool' && !feedMaxId) {
      bridgeResult = await fetchViaFeedPilotBridge({
        mode: feedSourceMode,
        requestId: req.headers['x-request-id'] || undefined,
        username: resolvedUsername,
        userId: resolvedUserId,
        limit: Number(src.count || src.limit || 12),
        maxId: feedMaxId,
        includeStories: shouldIncludeStories,
      });

      if (bridgeResult.ok) {
        const mappedBridgeResult = mapFeedPilotBridgeResponse(
          bridgeResult.data,
          bridgeResult.bridge
        );
        const returnedUsername = mappedBridgeResult?.data?.user?.username;
        const expectedUsername = resolvedUsername;
        if (expectedUsername && returnedUsername && expectedUsername.toLowerCase() !== returnedUsername.toLowerCase()) {
          bridgeResult.ok = false;
          bridgeResult.used = true;
          bridgeResult.retryable = true;
          bridgeResult.message = `FeedPilot bridge profile mismatch: expected @${expectedUsername} but received @${returnedUsername}.`;
          bridgeResult.code = 'IG_PROFILE_MISMATCH';
        } else {
          const bridgeEdges = mappedBridgeResult?.data?.user?.edge_owner_to_timeline_media?.edges || [];
          if (bridgeEdges.length === 0 && !isPrivateProfileResult(mappedBridgeResult) && feedSourceMode === 'bridge_then_pool') {
            bridgeResult.ok = false;
            bridgeResult.used = true;
            bridgeResult.retryable = true;
            bridgeResult.message = 'FeedPilot bridge returned no feed items (0 posts). Falling back to pool.';
            bridgeResult.code = 'IG_EMPTY_FEED';
          } else {
            res.setHeader('X-FeedPilot-Bridge', 'HIT');
          const logFile = logFeed({
            userId,
            request: {
              maxId: feedMaxId,
              source: 'feedpilot-bridge',
            },
            result: mappedBridgeResult,
          });
          const bridgeEndpoint =
            bridgeResult.bridge?.endpoint ||
            (process.env.FEEDPILOT_BRIDGE_URL
              ? `${process.env.FEEDPILOT_BRIDGE_URL.replace(/\/+$/, '')}/api/bridge/feed`
              : 'feedpilot-bridge');
          const bridgeAccount =
            bridgeResult.bridge?.accountUsername ||
            bridgeResult.bridge?.account ||
            bridgeResult.bridge?.resolvedAccountUsername ||
            bridgeResult.data?.accountUsername ||
            undefined;
          setFeedResolution(res, {
            resolvedFrom: 'FeedPilot Bridge',
            resolvedPath: bridgeEndpoint,
            proxy: 'bridge-device',
            logFile: logFile || undefined,
            details: {
              device: bridgeAccount || 'unknown',
            },
          });
          if (mappedBridgeResult?.feedpilot_bridge) {
            delete mappedBridgeResult.feedpilot_bridge;
          }
          recordRequest({ source: 'bridge', provider: 'bridge', success: true });
          return res.status(200).json(mappedBridgeResult);
        }
      }
    }

      if (bridgeResult.used) {
        recordRequest({ source: 'bridge', provider: 'bridge', success: false });
      }
      if (bridgeResult.used && (!bridgeResult.retryable || feedSourceMode !== 'bridge_then_pool')) {
        setFeedResolution(res, {
          resolvedFrom: 'FeedPilot Bridge (Failed)',
          resolvedPath: bridgeResult.bridge?.endpoint || 'feedpilot-bridge',
          error: bridgeResult.message,
        });
        return res.status(bridgeResult.status || 502).json({
          success: false,
          error: bridgeResult.message,
          code: bridgeResult.code,
          bridge: bridgeResult.bridge,
        });
      }

      if (bridgeResult.used) {
        res.setHeader('X-FeedPilot-Bridge', 'FALLBACK');
      }
    } else {
      res.setHeader('X-FeedPilot-Bridge', feedSourceMode === 'pool' ? 'DISABLED_POOL_MODE' : 'SKIPPED');
    }

    // Decide the account to use, in priority order. Only treat dominatorAccount
    // as an account when it's an object (a GET query could make it a string).
    let account =
      dominatorAccount && typeof dominatorAccount === 'object'
        ? dominatorAccount
        : null;
    const inlineAuth = authToken || sessionid || token;
    if (!account && (inlineAuth || proxy)) {
      account = poolStore.buildAccount({
        authToken: inlineAuth,
        csrfToken,
        proxy,
      });
    }

    const noAuthAvailable = !account && poolStore.listSessions().length === 0;
    const initialHadProxy = hasProxy(account);
    const requestedIgramFallback = igramFallback ?? useIgramFallback;
    const requestedHubFallback = hubFallback ?? useHubFallback;
    const selectedFallbackProviders = fallbackProviders({
      igramFallback: requestedIgramFallback,
      hubFallback: requestedHubFallback,
    });


    const feedOptions = {
      maxId: feedMaxId,
      minTimestamp,
      isNewBrowser: isNewBrowser === true || isNewBrowser === 'true',
      // Story/highlight enrichment — undefined values fall back to the env
      // defaults inside resolveStoryOptions().
      includeStories: resolvedIncludeStories,
      includeHighlightDetails,
      highlightDetailLimit,
    };

    let result;
    let primaryGqlError = null;
    let triedGraphQL = false;
    const primarySource = (
      process.env.USER_FEED_PRIMARY_SOURCE || 'graphql'
    ).trim().toLowerCase();

    // Step 1: If primary source is GraphQL (default), try it first!
    if (primarySource === 'graphql' && !noAuthAvailable) {
      triedGraphQL = true;
      try {
        result = await fetchFromGraphQL(userId, {
          first: Number(src.count || src.limit || 12),
          after: feedMaxId,
          account,
          useProxy: proxy ? true : undefined,
          includeStories: resolvedIncludeStories,
          includeHighlightDetails,
          highlightDetailLimit,
          numericUserId: src.numericUserId || src.userIdNumeric,
          skipBridge: Boolean(bridgeResult?.used),
        });
      } catch (err) {
        primaryGqlError = err;
      }
    }

    const gqlEdges = result?.data?.user?.edge_owner_to_timeline_media?.edges || [];
    const gqlSucceeded = gqlEdges.length > 0 || isPrivateProfileResult(result);

    // Step 2: If GraphQL didn't succeed, try Private API
    let privateFeedError = null;
    if (!gqlSucceeded && !noAuthAvailable) {
      try {
        // getUserFeed → resolveAccount() fills any still-missing cookies/proxy
        // from the encrypted pool.
        result = await getUserFeed(account, userId, feedOptions);
      } catch (err) {
        privateFeedError = err;
      }
    }

    const privateEdges = result?.data?.user?.edge_owner_to_timeline_media?.edges || [];
    const hasPostsAfterPrimary =
      gqlSucceeded || privateEdges.length > 0 || isPrivateProfileResult(result);

    const needsFallback =
      !gqlSucceeded &&
      (noAuthAvailable ||
        !hasPostsAfterPrimary ||
        shouldFallbackForError(privateFeedError) ||
        shouldFallbackForPrivateResult(result));

    if (needsFallback && !feedMaxId && !noAuthAvailable) {
      const retryReason =
        privateFeedError?.message || result?.error || 'Private feed failed before pool retry.';
      const retriedResult = await tryPoolSessionRetries({
        userId,
        feedOptions,
        account,
        initialHadProxy,
        retryReason,
        firstCount: Number(src.count || src.limit || 12),
        numericUserId: src.numericUserId || src.userIdNumeric,
        skipBridge: Boolean(bridgeResult?.used),
        tryGraphQL: primarySource === 'graphql',
      });
      if (retriedResult) {
        result = retriedResult;
        privateFeedError = null;
      }
    }

    const currentEdges = result?.data?.user?.edge_owner_to_timeline_media?.edges || [];
    const hasCurrentPosts = currentEdges.length > 0 || isPrivateProfileResult(result);

    const stillNeedsFallback =
      !gqlSucceeded &&
      (noAuthAvailable ||
        !hasCurrentPosts ||
        shouldFallbackForError(privateFeedError) ||
        shouldFallbackForPrivateResult(result));

    if (stillNeedsFallback && !feedMaxId) {
      const failedSource = bridgeResult?.used
        ? 'FeedPilot Bridge'
        : dominatorAccount
        ? 'Dominator Account'
        : inlineAuth || proxy
        ? 'Inline Auth Session'
        : triedGraphQL && !privateFeedError && (!result || !currentEdges.length)
        ? 'Instagram GraphQL & Private API'
        : triedGraphQL
        ? 'Instagram GraphQL'
        : noAuthAvailable
        ? 'Session Pool (Empty - No Auth Available)'
        : 'Instagram Private API (Session Pool)';

      const rawReason = noAuthAvailable
        ? 'No auth provided and the stored session pool is empty.'
        : primaryGqlError?.message ||
          privateFeedError?.message ||
          result?.error ||
          'Upstream returned 0 posts.';

      const reason = rawReason.includes('401')
        ? `${rawReason} (Session cookies expired or unauthorized)`
        : rawReason;

      const remainingProviders = triedGraphQL
        ? selectedFallbackProviders.filter((p) => p !== 'graphql')
        : selectedFallbackProviders;

      try {
        result = await getFallbackFeed(userId, {
          pages: 1,
          includeStories: resolvedIncludeStories,
          includeHighlightDetails,
          highlightDetailLimit,
          reason,
          failedSource,
          providers: remainingProviders.length ? remainingProviders : selectedFallbackProviders,
        });
      } catch (fallbackErr) {
        const failures = [...(fallbackErr.failures || [])];
        if (privateFeedError) {
          failures.unshift({ provider: 'private_api', error: privateFeedError.message });
        }
        if (primaryGqlError) {
          failures.unshift({ provider: 'graphql', error: primaryGqlError.message });
        }
        const err = Object.assign(new Error(fallbackErr.message || 'All feed providers failed.'), {
          status: fallbackErr.status || 502,
          failures,
          primaryGqlError: primaryGqlError?.message,
          privateFeedError: privateFeedError?.message,
        });
        if (noAuthAvailable) {
          err.message =
            `${err.message} No auth was available for the private feed path.`;
        }
        throw err;
      }
    } else if (primaryGqlError && !result) {
      throw primaryGqlError;
    } else if (privateFeedError && !result) {
      throw privateFeedError;
    } else if (noAuthAvailable) {
      setFeedResolution(res, {
        resolvedFrom: 'Failed (No auth)',
        error: 'No auth provided. Send authToken or add sessions via POST /api/sessions.',
      });
      return res.status(400).json({
        success: false,
        error:
          'No auth provided. Send "authToken" (+ optional "proxy"), a ' +
          '"dominatorAccount", or add sessions via POST /api/sessions.',
      });
    }

    // Success = at least one post in the web_profile_info edges, or a resolved
    // private account profile with follower/following counts.
    const edges = result?.data?.user?.edge_owner_to_timeline_media?.edges || [];
    const ok = edges.length > 0 || isPrivateProfileResult(result);


    // Log every call to its own JSON file (no secrets — only whether they
    // were supplied and where auth was sourced from).
    const logFile = logFeed({
      userId,
      request: {
        maxId: feedMaxId,
        minTimestamp,
        isNewBrowser,
        authTokenProvided: Boolean(inlineAuth),
        proxyProvided: Boolean(proxy),
        usedDominatorAccount: Boolean(dominatorAccount),
        igramFallbackEnabled: flag(requestedIgramFallback, process.env.USER_FEED_IGRAM_FALLBACK !== 'false'),
        hubFallbackEnabled: flag(requestedHubFallback, process.env.USER_FEED_HUB_FALLBACK !== 'false'),
        source: dominatorAccount
          ? 'dominatorAccount'
          : inlineAuth || proxy
          ? 'inline'
          : 'pool',
      },
      result,
    });

    const feedTarget = !isNumericId
      ? `${encodeURIComponent(String(userId).replace(/^@/, ''))}/username`
      : encodeURIComponent(userId);
    const feedPath = `/api/v1/feed/user/${feedTarget}/?count=12`;

    if (result?.fallback?.used) {
      const provider = result.fallback.provider || 'fallback';
      const hubUrl =
        provider === 'igram'
          ? (process.env.IGRAM_WORKER_HUB || 'https://api-wh.igram.world')
          : provider === 'fastdl'
          ? (process.env.FASTDL_WORKER_HUB || 'https://api-wh.fastdl.app')
          : provider === 'anonyig'
            ? (process.env.ANONYIG_WORKER_HUB || 'https://api-wh.anonyig.com')
            : 'https://www.instagram.com/graphql/query';
      const targetUser = !isNumericId ? String(userId).replace(/^@/, '') : userId;
      const rawReason = result.fallback.triggerReason || result.fallback.reason || '';
      const cleanReason = rawReason.includes('401')
        ? 'Session unauthorized or expired (401)'
        : rawReason.replace(/^Instagram GraphQL upstream failure:\s*/i, '');

      setFeedResolution(res, {
        resolvedFrom: `Fallback Provider (${provider})`,
        resolvedPath: `${hubUrl}/api/v1/user/${encodeURIComponent(targetUser)}`,
        provider,
        failedSource: result.fallback.failedSource || undefined,
        logFile: logFile || undefined,
        details: cleanReason ? { reason: cleanReason } : undefined,
      });
    } else if (result?.source === 'graphql') {
      const authSource = dominatorAccount ? 'dominatorAccount' : (inlineAuth || proxy ? 'inline' : 'pool');
      setFeedResolution(res, {
        resolvedFrom: 'Instagram GraphQL',
        resolvedPath: 'https://www.instagram.com/graphql/query/?doc_id=7950326061742207',
        authSource,
        proxy: initialHadProxy ? 'provided' : 'direct / pool',
        logFile: logFile || undefined,
      });
    } else if (result?.private_retry?.used) {
      setFeedResolution(res, {
        resolvedFrom: 'Instagram Private API (Proxy Retry)',
        resolvedPath: feedPath,
        authSource: dominatorAccount ? 'dominatorAccount' : (inlineAuth || proxy ? 'inline' : 'pool'),
        proxy: result.private_retry.proxy?.exitIp || 'pool-proxy',
        logFile: logFile || undefined,
      });
    } else {
      const authSource = dominatorAccount ? 'dominatorAccount' : (inlineAuth || proxy ? 'inline' : 'pool');
      setFeedResolution(res, {
        resolvedFrom: triedGraphQL ? 'Instagram Private API (Fallback)' : 'Instagram Private API',
        resolvedPath: feedPath,
        authSource,
        proxy: initialHadProxy ? 'provided' : 'direct / pool',
        logFile: logFile || undefined,
        ...(triedGraphQL ? {
          failedSource: 'Instagram GraphQL',
        } : {}),
      });
    }

    // 200 when we got posts, 502 when the upstream fetch yielded nothing.
    const poolSuccess = Boolean(ok);
    recordRequest({ source: 'pool', success: poolSuccess });
    if (result?.fallback?.used) {
      if (Array.isArray(result.fallback.failures)) {
        for (const failure of result.fallback.failures) {
          recordProviderOutcome({ provider: failure.provider, success: false });
        }
      }
      if (result.fallback.provider) {
        recordProviderOutcome({ provider: result.fallback.provider, success: poolSuccess });
      }
    } else if (result?.source === 'graphql') {
      recordProviderOutcome({ provider: 'graphql', success: poolSuccess });
    } else {
      recordProviderOutcome({ provider: 'private_api', success: poolSuccess });
    }
    return res.status(ok ? 200 : 502).json(result);
  } catch (err) {
    recordRequest({ source: 'pool', success: false });
    if (Array.isArray(err?.failures)) {
      for (const failure of err.failures) {
        recordProviderOutcome({ provider: failure.provider, success: false });
      }
    }
    setFeedResolution(res, {
      resolvedFrom: 'Failed (Error)',
      error: err.message,
    });
    return next(err);
  }
}

module.exports = { postUserFeed };
