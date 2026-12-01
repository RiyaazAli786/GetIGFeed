'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getFallbackFeed,
  normalizeUsername,
  orderedProviders,
  providerList,
  shouldFallbackForError,
  shouldFallbackForPrivateResult,
} = require('./feedFallback.service');
const { isPrivateProfileResult } = require('../utils/helpers');
const fastdl = require('../fastdl/service');

test('normalizeUsername accepts handles and Instagram profile URLs', () => {
  assert.equal(normalizeUsername('@instagram'), 'instagram');
  assert.equal(normalizeUsername('https://www.instagram.com/instagram/?hl=en'), 'instagram');
});

test('normalizeUsername rejects numeric ids because public fallbacks need handles', () => {
  assert.equal(normalizeUsername('25025320'), null);
});

test('providerList defaults to graphql, fastdl, igram, then anonyig', () => {
  assert.deepEqual(providerList(), ['graphql', 'fastdl', 'igram', 'anonyig']);
});

test('orderedProviders defaults to graphql, fastdl, igram, then anonyig without rotation', () => {
  assert.deepEqual(orderedProviders(), ['graphql', 'fastdl', 'igram', 'anonyig']);
});

test('orderedProviders preserves an explicitly supplied provider order', () => {
  assert.deepEqual(
    orderedProviders(['fastdl', 'igram', 'anonyig']),
    ['fastdl', 'igram', 'anonyig']
  );
});

test('orderedProviders rotates workers when rotate: true is passed on an array', () => {
  assert.deepEqual(
    orderedProviders(['fastdl', 'anonyig'], { rotate: true }),
    ['anonyig', 'fastdl']
  );
  assert.deepEqual(
    orderedProviders(['fastdl', 'anonyig'], { rotate: true }),
    ['fastdl', 'anonyig']
  );
});

test('orderedProviders excludes specified providers when exclude is supplied', () => {
  const result = orderedProviders(['graphql', 'fastdl', 'igram', 'anonyig'], {
    exclude: ['anonyig'],
  });
  assert.deepEqual(result, ['graphql', 'fastdl', 'igram']);
});

test('fastdl comes first after pool and anonyig at last in sequence', () => {
  const providers = orderedProviders();
  assert.equal(providers[0], 'graphql'); // pool provider
  assert.equal(providers[1], 'fastdl');  // fastdl first after pool
  assert.equal(providers[providers.length - 1], 'anonyig'); // anonyig at last
});

test('shouldFallbackForPrivateResult only triggers on empty 401-like failures', () => {
  assert.equal(
    shouldFallbackForPrivateResult({
      status: 'ok',
      error: 'Request failed with status 401',
      data: { user: { edge_owner_to_timeline_media: { edges: [] } } },
    }),
    true
  );

  assert.equal(
    shouldFallbackForPrivateResult({
      status: 'ok',
      error: 'Request timed out',
      data: { user: { edge_owner_to_timeline_media: { edges: [] } } },
    }),
    false
  );

  assert.equal(
    shouldFallbackForPrivateResult({
      status: 'ok',
      error: 'Request failed with status 401',
      data: { user: { edge_owner_to_timeline_media: { edges: [{ node: { id: '1' } }] } } },
    }),
    false
  );
});

test('shouldFallbackForPrivateResult triggers on Instagram spam-block failures', () => {
  assert.equal(
    shouldFallbackForPrivateResult({
      status: 'ok',
      error: 'Instagram flagged the feed request as spam (HTTP 400).',
      data: { user: { edge_owner_to_timeline_media: { edges: [] } } },
    }),
    true
  );
});

test('shouldFallbackForError recognizes thrown 401 failures', () => {
  assert.equal(shouldFallbackForError(Object.assign(new Error('Unauthorized'), { status: 401 })), true);
  assert.equal(shouldFallbackForError(new Error('Request failed with status 401')), true);
  assert.equal(shouldFallbackForError(new Error('Request failed with status 500')), false);
});

test('isPrivateProfileResult accepts private profiles with follower/following counts and 0 posts', () => {
  assert.equal(
    isPrivateProfileResult({
      data: {
        user: {
          username: '_ghaint_ramgarhia_',
          is_private: true,
          edge_followed_by: { count: 420 },
          edge_follow: { count: 180 },
          edge_owner_to_timeline_media: { count: 12, edges: [] },
        },
      },
    }),
    true
  );

  assert.equal(
    isPrivateProfileResult({
      data: {
        user: {
          username: 'public_empty',
          is_private: false,
          edge_followed_by: { count: 10 },
          edge_follow: { count: 5 },
          edge_owner_to_timeline_media: { count: 0, edges: [] },
        },
      },
    }),
    false
  );

  assert.equal(
    isPrivateProfileResult({
      data: {
        user: {
          username: '_ghaint_ramgarhia_',
          is_private: true,
          edge_owner_to_timeline_media: { count: 0, edges: [] },
        },
      },
    }),
    false
  );
});

test('shouldFallbackForPrivateResult does not trigger fallback on resolved private profile', () => {
  assert.equal(
    shouldFallbackForPrivateResult({
      status: 'ok',
      error: 'Request failed with status 401',
      data: {
        user: {
          username: '_ghaint_ramgarhia_',
          is_private: true,
          edge_followed_by: { count: 420 },
          edge_follow: { count: 180 },
          edge_owner_to_timeline_media: { edges: [] },
        },
      },
    }),
    false
  );
});

test('getFallbackFeed returns resolved private profile with counts instead of marking it failed', async () => {
  const originalGetConvertedFeed = fastdl.getConvertedFeed;
  try {
    fastdl.getConvertedFeed = async () => ({
      status: 'ok',
      source: 'fastdl',
      data: {
        user: {
          id: '123456',
          username: '_ghaint_ramgarhia_',
          is_private: true,
          edge_followed_by: { count: 420 },
          edge_follow: { count: 180 },
          edge_owner_to_timeline_media: { count: 15, edges: [] },
        },
      },
    });

    const result = await getFallbackFeed('_ghaint_ramgarhia_', {
      providers: ['fastdl'],
      proxy: null,
    });
    assert.equal(result.data.user.is_private, true);
    assert.equal(result.data.user.edge_followed_by.count, 420);
    assert.equal(result.data.user.edge_follow.count, 180);
    assert.equal(result.fallback.used, true);
    assert.equal(result.fallback.provider, 'fastdl');
  } finally {
    fastdl.getConvertedFeed = originalGetConvertedFeed;
  }
});
