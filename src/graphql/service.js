'use strict';

/**
 * src/graphql/service.js
 *
 * Fetches Instagram timeline posts via the official GraphQL doc_id query:
 *   GET /graphql/query/?doc_id=7950326061742207&variables={id,first}
 *
 * User ID resolution: uses the public web_profile_info endpoint
 * (no session needed — works like a browser visiting a profile).
 *
 * The GraphQL query itself requires a valid Instagram session from the pool.
 */

const { getWebParameter } = require('../services/webParameter');
const { getCsrfToken } = require('../services/authToken.service');
const poolStore = require('../store/poolStore');
const { X_IG_APP_ID, X_ASBD_ID } = require('../config/constants');
const { pickCount } = require('../utils/mapFeedToWebProfile');
const { isPrivateProfileResult } = require('../utils/helpers');

/** doc_id for the timeline media GraphQL query (confirmed working 2026-08). */
const GRAPHQL_DOC_ID = '7950326061742207';

const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });

function cookiesFromSession(session) {
  if (!session) return [];
  if (Array.isArray(session.cookies) && session.cookies.length) return session.cookies;
  const cookies = [];
  if (session.sessionid) cookies.push({ name: 'sessionid', value: session.sessionid, domain: 'instagram.com' });
  if (session.csrftoken) cookies.push({ name: 'csrftoken', value: session.csrftoken, domain: 'instagram.com' });
  if (session.dsUserId) cookies.push({ name: 'ds_user_id', value: session.dsUserId, domain: 'instagram.com' });
  if (session.mid) cookies.push({ name: 'mid', value: session.mid, domain: 'instagram.com' });
  return cookies;
}

function graphQLAccount(opts = {}) {
  if (opts.account) return opts.account;
  if (opts.useProxy === false) {
    const session = poolStore.nextSession();
    const cookies = cookiesFromSession(session);
    return cookies.length ? { cookies } : null;
  }
  return poolStore.resolveAccount();
}

// ─── Headers ────────────────────────────────────────────────────────────────

function webBrowserHeaders(extra = {}) {
  return {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'x-ig-app-id': X_IG_APP_ID,
    'x-asbd-id': X_ASBD_ID,
    ...extra,
  };
}

function graphQLWebHeaders(param = {}, csrfToken = '') {
  // GraphQL is a web endpoint. The mobile-style Bearer IGT authorization header
  // can make these requests look unlike normal browser traffic, so use cookies
  // plus the web CSRF/claim headers only.
  return webBrowserHeaders({
    ...(csrfToken ? { 'x-csrftoken': csrfToken } : {}),
    ...(param.xIgClaim ? { 'x-ig-www-claim': param.xIgClaim } : {}),
  });
}

// ─── User ID resolution ──────────────────────────────────────────────────────

/**
 * Resolve a handle to its numeric Instagram user ID.
 *
 * Strategies tried in order (first win returns):
 *   1. Pool client web_profile_info / topsearch with auth headers and proxy.
 *   2. FastDL userInfo lookup (FastDL comes first after pool).
 *   3. Native HTTPS fetch of web_profile_info — public, no session.
 *   4. Sessionless story viewer profile lookup (storynavigation / asmn).
 *   5. anonyig getUser — tried at last in sequence.
 */
async function resolveUserId(username) {
  const clean = String(username || '').trim().replace(/^@/, '');
  if (clean && /^\d+$/.test(clean)) return clean;

  // ── Strategy 1: pool client with auth headers and proxy (check pool first) ─
  try {
    const account = poolStore.resolveAccount();
    if (account) {
      const param = getWebParameter(account);
      const headers = graphQLWebHeaders(param, param.csrfToken);
      try {
        const url =
          'https://www.instagram.com/api/v1/users/web_profile_info/?' +
          `username=${encodeURIComponent(clean)}`;
        const r = await param.client.get(url, { headers });
        const id = r.data?.data?.user?.id ?? r.data?.data?.user?.pk_id;
        if (id && String(id).match(/^\d+$/)) return String(id);
      } catch (_) {}

      try {
        const searchUrl =
          `https://www.instagram.com/api/v1/fbsearch/topsearch_flat/?query=${encodeURIComponent(clean)}&context=blended`;
        const r = await param.client.get(searchUrl, { headers });
        const users = r.data?.users || r.data?.list || [];
        for (const item of users) {
          const u = item?.user || item;
          if (String(u?.username || '').toLowerCase() === clean.toLowerCase()) {
            const id = u?.pk || u?.pk_id || u?.id;
            if (id && String(id).match(/^\d+$/)) return String(id);
          }
        }
      } catch (_) {}
    }
  } catch (_) {}

  // ── Strategy 2: FastDL userInfo (FastDL comes first after pool) ───────────
  try {
    const fastdlService = require('../fastdl/service');
    const res = await fastdlService.getClient().userInfo(clean);
    const id = res?.result?.[0]?.user?.pk || res?.result?.[0]?.user?.id;
    if (id && String(id).match(/^\d+$/)) return String(id);
  } catch (_) {}

  // ── Strategy 3: public web_profile_info via native https ─────────────────
  try {
    const user = await fetchWebProfileInfoUser(clean);
    const id = user?.id ?? user?.pk_id;
    if (id && String(id).match(/^\d+$/)) return String(id);
  } catch (_) {}

  // ── Strategy 4: third-party story viewer profile lookup (sessionless) ────
  try {
    const { fetchMedia } = require('../services/instagramStory.service');
    const media = await fetchMedia(clean);
    const id = media?.model?.id || media?.model?.pk_id;
    if (id && String(id).match(/^\d+$/)) return String(id);
  } catch (_) {}

  // ── Strategy 5: anonyig getUser (at last in sequence) ────────────────────
  try {
    const anonyigService = require('../anonyig/service');
    const user = await anonyigService.getUser(clean);
    const id = user?.data?.id ?? user?.data?.pk_id ?? user?.id;
    if (id && String(id).match(/^\d+$/)) return String(id);
  } catch (_) {}

  throw Object.assign(
    new Error(`Could not resolve username "${username}" to a numeric user ID.`),
    { status: 404 }
  );
}

/**
 * Fetch the numeric user ID from the public web_profile_info endpoint using
 * Node's native https module (avoids any axios base-URL / interceptor issues).
 */
function fetchWebProfileInfoUser(username) {
  return new Promise((resolve, reject) => {
    const https = require('https');
    const url =
      `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`;
    const options = {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        Accept: '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'x-ig-app-id': X_IG_APP_ID,
        'x-asbd-id': X_ASBD_ID,
      },
    };
    https.get(url, options, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(raw);
          resolve(parsed?.data?.user || null);
        } catch {
          resolve(null);
        }
      });
    }).on('error', reject);
  });
}


// ─── GraphQL query ───────────────────────────────────────────────────────────

/** Fetch a profile header for the converted GraphQL response when available. */
async function fetchProfileForConvertedResponse(handle, fallbackId, param, headers) {
  const clean = String(handle || '').trim().replace(/^@/, '');
  if (!clean || /^\d+$/.test(clean)) {
    return { id: fallbackId || clean, username: null };
  }

  try {
    const user = await fetchWebProfileInfoUser(clean);
    if (user) return user;
  } catch (_) {}

  try {
    const url =
      'https://www.instagram.com/api/v1/users/web_profile_info/?' +
      `username=${encodeURIComponent(clean)}`;
    const r = await param.client.get(url, { headers });
    return r.data?.data?.user || null;
  } catch (_) {}

  return { id: fallbackId, username: clean };
}

function convertedUserProfile(user, fallbackId, fallbackUsername) {
  return {
    id: String(user?.id ?? user?.pk_id ?? fallbackId ?? ''),
    username: user?.username ?? fallbackUsername,
    full_name: user?.full_name ?? null,
    is_private: Boolean(user?.is_private),
    is_verified: Boolean(user?.is_verified),
    profile_pic_url: user?.profile_pic_url ?? null,
    profile_pic_url_hd: user?.profile_pic_url_hd ?? user?.profile_pic_url ?? null,
    edge_followed_by: {
      count: pickCount(user, 'follower_count', 'edge_followed_by', 'followers_count', 'followers') ?? 0,
    },
    edge_follow: {
      count: pickCount(user, 'following_count', 'edge_follow', 'follows_count', 'following') ?? 0,
    },
  };
}

/**
 * Fetch timeline posts for a handle via the Instagram GraphQL doc_id query.
 *
 * Returns data in the web_profile_info-shaped envelope so existing consumers
 * can read it without changes:
 *   { data: { user: { edge_owner_to_timeline_media: { count, page_info, edges } } }, status, source }
 *
 * @param {string} username   Instagram handle (with or without @).
 * @param {object} [opts]
 * @param {number} [opts.first=12]  Posts per page (max ~50 before IG complains).
 * @param {string} [opts.after]     Pagination cursor (end_cursor from a prior response).
 */
async function fetchFromGraphQL(username, opts = {}) {
  const handle = String(username || '').trim().replace(/^@/, '');
  if (!handle) throw badRequest('username is required.');

  const first = Math.min(parseInt(opts.first || opts.count || opts.limit, 10) || 12, 50);
  const after = opts.after || opts.endCursor || opts.maxId || null;

  // Draw auth from the pool. /api/user-feed fallback disables proxy here so
  // only the AnonyIG and FastDL worker fallbacks consume proxy pool entries.
  const account = graphQLAccount(opts);
  const param = getWebParameter(account);

  // Get a fresh CSRF token if available; silently fall back to cookie-derived.
  let csrfToken = param.csrfToken || '';
  try {
    const tok = await getCsrfToken(account);
    if (tok?.csrfToken) csrfToken = tok.csrfToken;
  } catch (_) {}

  const baseHeaders = graphQLWebHeaders(param, csrfToken);

  // ── Step 1: Resolve user ID ──────────────────────────────────────────────
  let userId = opts.numericUserId || opts.userIdNumeric || (/^\d+$/.test(handle) ? handle : null);
  let profileUser = null;
  try {
    if (!userId) {
      profileUser = await fetchProfileForConvertedResponse(handle, null, param, baseHeaders);
      userId = profileUser?.id ?? profileUser?.pk_id;
    }
    if (!userId || !String(userId).match(/^\d+$/)) userId = await resolveUserId(handle);
    userId = String(userId);
  } catch (err) {
    throw err; // already has the right status code
  }


  // ── Step 2: Run the GraphQL query ────────────────────────────────────────
  const variables = { id: userId, include_clips_attribution_info: false, first };
  if (after) variables.after = after;

  const qUrl =
    'https://www.instagram.com/graphql/query/?' +
    `doc_id=${GRAPHQL_DOC_ID}&variables=${encodeURIComponent(JSON.stringify(variables))}`;

  let gqlData = null;
  let gqlUser = {};
  let timeline = {};
  let edges = [];
  let source = 'graphql';

  try {
    const r = await param.client.get(qUrl, { headers: baseHeaders, timeout: 5000 });
    if (r.status >= 200 && r.status < 300 && r.data && typeof r.data === 'object') {
      gqlData = r.data;
      gqlUser = gqlData?.data?.user || {};
      timeline = gqlUser.edge_owner_to_timeline_media || {};
      edges = Array.isArray(timeline.edges) ? timeline.edges : [];
    }
  } catch (_) {
    // Upstream doc_id query failed — fall back to getUserFeed below
  }

  // ── Step 2b: Fall back to pool private API if web GraphQL returned HTML or 0 edges
  if (!edges.length) {
    try {
      const { getUserFeed } = require('../services/instagram.service');
      const feedRes = await getUserFeed(account, userId, {
        count: first,
        maxId: after,
        includeStories: false,
      });
      if (feedRes?.data?.user) {
        const feedUser = feedRes.data.user;
        const feedTimeline = feedUser.edge_owner_to_timeline_media || {};
        const feedEdges = Array.isArray(feedTimeline.edges) ? feedTimeline.edges : [];
        if (feedEdges.length) {
          edges = feedEdges;
          timeline = feedTimeline;
          gqlUser = feedUser;
          source = 'pool';
        } else if (isPrivateProfileResult(feedRes)) {
          gqlUser = feedUser;
          source = 'pool';
        }
      }
    } catch (_) {}
  }

  // ── Step 2c: Fall back to FeedPilot Android Bridge if pool returned 0 edges
  if (!edges.length && !opts.skipBridge) {
    try {
      const { fetchViaFeedPilotBridge } = require('../services/feedPilotBridge.service');
      const { mapFeedPilotBridgeResponse } = require('../utils/mapFeedPilotBridgeResponse');
      const bridgeRes = await fetchViaFeedPilotBridge({
        username: handle,
        limit: first,
        includeStories: false,
      });
      if (bridgeRes?.ok && bridgeRes?.data) {
        const mapped = mapFeedPilotBridgeResponse(bridgeRes.data, bridgeRes.bridge);
        if (mapped?.data?.user) {
          gqlUser = mapped.data.user;
          timeline = gqlUser.edge_owner_to_timeline_media || {};
          edges = Array.isArray(timeline.edges) ? timeline.edges : [];
          if (edges.length) {
            source = 'bridge';
          }
        }
      }
    } catch (_) {}
  }

  // ── Step 3: Normalise the response ───────────────────────────────────────
  // The GraphQL response already mirrors web_profile_info shape:
  //   data.user.edge_owner_to_timeline_media.{ count, page_info, edges }
  // We just wrap it and add metadata.
  const pageInfo = timeline.page_info || {};
  const userProfile = convertedUserProfile(
    { ...(profileUser || {}), ...(gqlUser || {}) },
    userId,
    handle
  );

const {
  resolveStoryOptions,
  fetchStoryBundle,
  attachStoryNodes,
} = require('../services/feedStoryMerge');

  const response = {
    success: true,
    source,
    userId,
    username: handle,
    count: edges.length,
    totalCount: timeline.count ?? (edges.length || null),
    hasNextPage: Boolean(pageInfo.has_next_page),
    endCursor: pageInfo.end_cursor ?? null,
    data: {
      user: {
        ...userProfile,
        edge_owner_to_timeline_media: {
          count: timeline.count ?? edges.length,
          page_info: {
            has_next_page: Boolean(pageInfo.has_next_page),
            end_cursor: pageInfo.end_cursor ?? null,
          },
          edges,
        },
      },
    },
    status: gqlData?.status || 'ok',
  };

  const storyOptions = resolveStoryOptions(opts);
  if (storyOptions.enabled) {
    const bundle = await fetchStoryBundle(handle, storyOptions);
    attachStoryNodes(response, bundle, storyOptions);
  }

  return response;
}

module.exports = {
  resolveUserId,
  fetchFromGraphQL,
  graphQLWebHeaders,
};
