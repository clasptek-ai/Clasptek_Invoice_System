/**
 * scripts/_test_helpers/oauth_test_auth_fixture.js
 *
 * Isolated offline test fixture for Google OAuth unit suites (FR-04A Production Hotfix).
 * - Never imported by deployable runtime modules (app/, lib/, api/, proxy.ts).
 * - Exercises the REAL authenticateCaller() code path (/auth/v1/user + /rest/v1/tenant_memberships
 *   + canonical 7-role check + multi-tenant selection) via dependency-injected HTTP transport.
 * - Explicitly rejects legacy mock tokens (test_valid_jwt, mock_*, sim_test_token).
 */

'use strict';

const crypto = require('crypto');

const STAGING_TEST_SUPABASE_URL = 'https://dwhjoiebzwnjdpcvcwvs.supabase.co';
const PRODUCTION_TEST_SUPABASE_URL = 'https://logaawoigfxnisimfatf.supabase.co';
const TEST_SERVICE_KEY = 'fixture_service_role_key_fr04a_offline_only';
const TEST_ANON_KEY = 'fixture_anon_key_fr04a_offline_only';

function installOAuthTestAuthFixture(oauthConfig) {
  const tokenDirectory = new Map();
  const userMemberships = new Map();

  function ensureTestSupabaseEnv() {
    const isProdSim =
      process.env.VERCEL_ENV === 'production' ||
      process.env.CLASPTEK_ENV === 'production';
    const expectedUrl = isProdSim ? PRODUCTION_TEST_SUPABASE_URL : STAGING_TEST_SUPABASE_URL;

    if (!process.env.SUPABASE_URL && !process.env.NEXT_PUBLIC_SUPABASE_URL) {
      process.env.SUPABASE_URL = expectedUrl;
      process.env.NEXT_PUBLIC_SUPABASE_URL = expectedUrl;
    } else if (
      process.env.SUPABASE_URL === STAGING_TEST_SUPABASE_URL &&
      process.env.NEXT_PUBLIC_SUPABASE_URL === STAGING_TEST_SUPABASE_URL &&
      isProdSim
    ) {
      process.env.SUPABASE_URL = PRODUCTION_TEST_SUPABASE_URL;
      process.env.NEXT_PUBLIC_SUPABASE_URL = PRODUCTION_TEST_SUPABASE_URL;
    } else if (
      process.env.SUPABASE_URL === PRODUCTION_TEST_SUPABASE_URL &&
      process.env.NEXT_PUBLIC_SUPABASE_URL === PRODUCTION_TEST_SUPABASE_URL &&
      !isProdSim
    ) {
      process.env.SUPABASE_URL = STAGING_TEST_SUPABASE_URL;
      process.env.NEXT_PUBLIC_SUPABASE_URL = STAGING_TEST_SUPABASE_URL;
    }

    if (!process.env.SUPABASE_SERVICE_ROLE_KEY && !process.env.SUPABASE_SECRET_KEY) {
      process.env.SUPABASE_SERVICE_ROLE_KEY = TEST_SERVICE_KEY;
    }
    if (!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY && !process.env.SUPABASE_ANON_KEY) {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = TEST_ANON_KEY;
    }
  }

  ensureTestSupabaseEnv();

  function issueFixtureJwt({
    id = '00000000-0000-4000-8000-000000000001',
    email = 'admin@clasptek.org',
    tenantId = 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6',
    role = 'SUPER_ADMIN',
    status = 'active',
    memberships = null,
    responseHeaders = {},
  } = {}) {
    ensureTestSupabaseEnv();
    const nonce = crypto.randomBytes(12).toString('base64url');
    const token = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyIiwibm9uY2UiOiIke25vbmNlfSJ9.${nonce}`;
    const resolvedMemberships = Array.isArray(memberships)
      ? memberships
      : [{ tenant_id: tenantId, role: typeof role === 'string' ? role.toUpperCase() : role, status }];
    tokenDirectory.set(token, {
      user: { id, email },
      memberships: resolvedMemberships,
      responseHeaders,
    });
    userMemberships.set(id, { rows: resolvedMemberships, responseHeaders });
    return token;
  }

  oauthConfig.setTestAuthHttpsInterceptor(async (url, options = {}) => {
    const authHeader = options.headers?.Authorization || options.headers?.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (url.includes('/auth/v1/user')) {
      if (
        !bearer ||
        bearer === 'test_valid_jwt' ||
        bearer.startsWith('mock_') ||
        bearer === 'sim_test_token'
      ) {
        return { status: 401, headers: {}, body: { message: 'Invalid JWT' } };
      }
      const entry = tokenDirectory.get(bearer);
      if (!entry) {
        return { status: 401, headers: {}, body: { message: 'Session expired or invalid' } };
      }
      return { status: 200, headers: {}, body: entry.user };
    }

    if (url.includes('/rest/v1/tenant_memberships')) {
      const expectedServiceKey =
        process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '';
      const makeRangeHeaders = (rows, overrides) => {
        const hasOverride = overrides && Object.keys(overrides).some((k) => k.toLowerCase() === 'content-range');
        if (hasOverride) return { ...overrides };
        const count = Array.isArray(rows) ? rows.length : 0;
        return {
          'content-range': count > 0 ? `0-${count - 1}/${count}` : '*/0',
          ...(overrides || {}),
        };
      };
      const entryByToken = tokenDirectory.get(bearer);
      if (entryByToken) {
        return {
          status: 200,
          headers: makeRangeHeaders(entryByToken.memberships, entryByToken.responseHeaders),
          body: entryByToken.memberships,
        };
      }
      if (!expectedServiceKey || bearer !== expectedServiceKey) {
        return { status: 401, headers: {}, body: { message: 'Unauthorized service query' } };
      }
      const u = new URL(url);
      const userFilter = u.searchParams.get('user_id') || '';
      const uid = userFilter.startsWith('eq.') ? userFilter.slice(3) : '';
      const rec = userMemberships.get(uid);
      const rows = rec?.rows || [];
      return {
        status: 200,
        headers: makeRangeHeaders(rows, rec?.responseHeaders),
        body: rows,
      };
    }

    return { status: 404, headers: {}, body: { message: 'Unexpected auth URL in fixture' } };
  });

  function teardown() {
    oauthConfig.setTestAuthHttpsInterceptor(null);
    tokenDirectory.clear();
    userMemberships.clear();
  }

  return {
    issueFixtureJwt,
    ensureTestSupabaseEnv,
    teardown,
  };
}

module.exports = {
  installOAuthTestAuthFixture,
};
