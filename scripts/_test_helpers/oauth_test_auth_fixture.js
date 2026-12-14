/**
 * scripts/_test_helpers/oauth_test_auth_fixture.js
 *
 * Isolated offline test fixture for Google OAuth unit suites (FR-02A).
 * - Never imported by deployable runtime modules (app/, lib/, api/, proxy.ts).
 * - Exercises the REAL authenticateCaller() code path (/auth/v1/user + /rest/v1/tenant_memberships
 *   + canonical 7-role check + multi-tenant selection) via dependency-injected HTTP transport.
 * - Explicitly rejects legacy mock tokens (test_valid_jwt, mock_*, sim_test_token).
 */

const crypto = require('crypto');

const STAGING_TEST_SUPABASE_URL = 'https://dwhjoiebzwnjdpcvcwvs.supabase.co';
const PRODUCTION_TEST_SUPABASE_URL = 'https://logaawoigfxnisimfatf.supabase.co';
const TEST_ANON_KEY = 'fixture_anon_key_fr02a_offline_only';

function installOAuthTestAuthFixture(oauthConfig) {
  const tokenDirectory = new Map();

  // Ensure Supabase URL & anon key exist for resolveSupabaseConfig() when offline test scripts
  // run without .env.local loaded. Respects VERCEL_ENV=production vs staging URL guard.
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

    if (!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY && !process.env.SUPABASE_ANON_KEY) {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = TEST_ANON_KEY;
    }
  }

  ensureTestSupabaseEnv();

  /**
   * Issue a random synthetic JWT-shaped token mapped to a simulated user & active memberships.
   */
  function issueFixtureJwt({
    id = 'usr_fixture_admin',
    email = 'admin@clasptek.org',
    tenantId = 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6',
    role = 'SUPER_ADMIN',
    status = 'active',
    memberships = null,
  } = {}) {
    ensureTestSupabaseEnv();
    const nonce = crypto.randomBytes(12).toString('base64url');
    const token = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIke2lkfSIsIm5vbmNlIjoiJHtub25jZX0ifQ.${nonce}`;
    const resolvedMemberships = Array.isArray(memberships)
      ? memberships
      : [{ tenant_id: tenantId, role: String(role).toUpperCase(), status }];
    tokenDirectory.set(token, {
      user: { id, email },
      memberships: resolvedMemberships,
    });
    return token;
  }

  oauthConfig.setTestAuthHttpsInterceptor(async (url, options = {}) => {
    const authHeader = options.headers?.Authorization || options.headers?.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    // Never accept legacy magic tokens even inside fixture transport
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

    if (url.includes('/auth/v1/user')) {
      return { status: 200, headers: {}, body: entry.user };
    }

    if (url.includes('/rest/v1/tenant_memberships')) {
      return { status: 200, headers: {}, body: entry.memberships };
    }

    return { status: 404, headers: {}, body: { message: 'Unexpected auth URL in fixture' } };
  });

  function teardown() {
    oauthConfig.setTestAuthHttpsInterceptor(null);
    tokenDirectory.clear();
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
