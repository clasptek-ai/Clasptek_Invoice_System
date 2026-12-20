/**
 * scripts/test_fr04a_hotfix_google_auth_fail_closed.js
 *
 * Track A (FR-04A) — Isolated Production Google OAuth Authentication Hotfix Security Suite.
 * Strict Offline Execution: Hard-blocks all outbound TCP/TLS network sockets.
 * Zero Production probing, zero database writes.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const net = require('net');
const tls = require('tls');

// Hard-block all outbound TCP/TLS sockets
function blockSocket(fnName) {
  throw new Error(`NETWORK_SOCKET_PROHIBITED: Offline hotfix suite blocked ${fnName}`);
}
net.connect = () => blockSocket('net.connect');
net.createConnection = () => blockSocket('net.createConnection');
net.Socket.prototype.connect = function () { blockSocket('net.Socket.prototype.connect'); };
tls.connect = () => blockSocket('tls.connect');

const ROOT = path.resolve(__dirname, '..');
const oauthConfig = require(path.join(ROOT, 'api/_lib/google-oauth-config.js'));
const googleAuthHandler = require(path.join(ROOT, 'api/auth/google/auth.js'));
const { installOAuthTestAuthFixture } = require(path.join(ROOT, 'scripts/_test_helpers/oauth_test_auth_fixture.js'));

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err.message}`);
    failed++;
  }
}

function makeReqRes({ method = 'GET', url = '/api/auth/google/status', headers = {}, body = undefined } = {}) {
  const req = {
    method,
    url,
    headers,
    body,
    query: {},
  };
  const res = {
    statusCode: 200,
    headers: {},
    raw: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(payload = '') { this.raw = String(payload); return this; },
    json() { return JSON.parse(this.raw || '{}'); },
  };
  return { req, res };
}

function encodeCookieJwt(jwt) {
  const payload = Buffer.from(JSON.stringify({ access_token: jwt }), 'utf8').toString('base64');
  return `sb-dwhjoiebzwnjdpcvcwvs-auth-token=base64-${payload}`;
}

async function main() {
  console.log('======================================================================');
  console.log(' CLASPTEK FR-04A — PRODUCTION GOOGLE AUTH HOTFIX SECURITY SUITE');
  console.log('======================================================================\n');

  // 1. Static source verification
  await test('1. Static check: api/_lib/google-oauth-config.js contains zero mock-token or __testUser auth branches', () => {
    const src = fs.readFileSync(path.join(ROOT, 'api/_lib/google-oauth-config.js'), 'utf8');
    const fnStart = src.indexOf('async function authenticateCaller(');
    const fnEnd = src.indexOf('function validateReturnUrl(', fnStart);
    assert(fnStart > 0 && fnEnd > fnStart, 'authenticateCaller boundaries must exist');
    const fnBody = src.slice(fnStart, fnEnd);
    for (const forbidden of [
      'test_valid_jwt',
      'sim_test_token',
      "startsWith('mock_')",
      '__testUser',
      '__testUnauthenticated',
      'usr_test_admin',
      "|| 'STAFF'",
    ]) {
      assert(!fnBody.includes(forbidden), `Forbidden shortcut "${forbidden}" must not exist in authenticateCaller`);
    }
  });

  // 2. Unauthenticated requests denied
  await test('2. Unauthenticated requests (missing Authorization and Cookie) fail closed with MISSING_TOKEN', async () => {
    const r1 = await oauthConfig.authenticateCaller({ headers: {} });
    assert.strictEqual(r1.authenticated, false);
    assert.strictEqual(r1.error, 'MISSING_TOKEN');
  });

  // 3. Previously recognized fabricated credentials denied EVEN under NODE_ENV=test + CLASPTEK_TEST_MODE=true
  await test('3. Fabricated mock tokens and req.__testUser fail closed even with NODE_ENV=test & CLASPTEK_TEST_MODE=true', async () => {
    process.env.NODE_ENV = 'test';
    process.env.CLASPTEK_TEST_MODE = 'true';
    const fixture = installOAuthTestAuthFixture(oauthConfig);
    try {
      for (const badToken of ['test_valid_jwt', 'mock_super_admin', 'mock_12345', 'sim_test_token']) {
        const res = await oauthConfig.authenticateCaller({
          headers: { Authorization: `Bearer ${badToken}` },
        });
        assert.strictEqual(res.authenticated, false, `Token ${badToken} must be rejected`);
        assert.strictEqual(res.error, 'INVALID_TOKEN');
      }

      const injectedUserRes = await oauthConfig.authenticateCaller({
        headers: {},
        __testUser: { id: 'spoof', email: 'spoof@clasptek.org', role: 'SUPER_ADMIN', tenantId: 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6' },
      });
      assert.strictEqual(injectedUserRes.authenticated, false);
      assert.strictEqual(injectedUserRes.error, 'MISSING_TOKEN');
    } finally {
      fixture.teardown();
    }
  });

  // 4. Deployed runtime markers AND non-test NODE_ENV block test interceptor registration and execution
  await test('4. Deployed runtime markers and non-test NODE_ENV block test interceptors', async () => {
    for (const [k, v] of [['VERCEL', '1'], ['VERCEL_URL', 'clasptek.vercel.app'], ['AWS_LAMBDA_FUNCTION_NAME', 'fn-auth']]) {
      const prev = process.env[k];
      process.env[k] = v;
      try {
        assert.strictEqual(oauthConfig.isDeployedServerRuntime(), true);
        assert.throws(() => oauthConfig.setTestHttpsInterceptor(() => ({})), /SECURITY_ERROR/);
        assert.throws(() => oauthConfig.setTestAuthHttpsInterceptor(() => ({})), /SECURITY_ERROR/);
      } finally {
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
    }
    // Missing deployment markers with NODE_ENV=production or unset must ALSO block test interceptors
    const prevNodeEnv = process.env.NODE_ENV;
    for (const badEnv of ['production', 'development', undefined]) {
      if (badEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = badEnv;
      assert.strictEqual(oauthConfig.isDeployedServerRuntime(), false);
      assert.throws(() => oauthConfig.setTestHttpsInterceptor(() => ({})), /SECURITY_ERROR/);
      assert.throws(() => oauthConfig.setTestAuthHttpsInterceptor(() => ({})), /SECURITY_ERROR/);
    }
    process.env.NODE_ENV = prevNodeEnv;
    assert.strictEqual(oauthConfig.isDeployedServerRuntime(), false);
  });

  // 5. Missing, conflicting, and quarantined configuration fail closed
  await test('5. Missing or conflicting Supabase configuration fails closed (CONFIGURATION_ERROR) even in test mode', async () => {
    const saved = {
      SUPABASE_URL: process.env.SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
      SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
    };
    try {
      process.env.NODE_ENV = 'test';
      process.env.CLASPTEK_TEST_MODE = 'true';
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_SECRET_KEY;

      const missingRes = await oauthConfig.authenticateCaller({
        headers: { Authorization: 'Bearer some.jwt.token' },
      });
      assert.strictEqual(missingRes.authenticated, false);
      assert.strictEqual(missingRes.error, 'CONFIGURATION_ERROR');

      // Conflicting service keys -> CONFIGURATION_ERROR
      process.env.SUPABASE_URL = 'https://dwhjoiebzwnjdpcvcwvs.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'key_one';
      process.env.SUPABASE_SECRET_KEY = 'key_two';
      const conflictRes = await oauthConfig.authenticateCaller({
        headers: { Authorization: 'Bearer some.jwt.token' },
      });
      assert.strictEqual(conflictRes.authenticated, false);
      assert.strictEqual(conflictRes.error, 'CONFIGURATION_ERROR');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  // 6. Malformed, expired, invalid, and network-error tokens fail closed
  await test('6. Malformed cookies, expired/invalid tokens, and upstream auth errors fail closed', async () => {
    const fixture = installOAuthTestAuthFixture(oauthConfig);
    try {
      const malformedCookie = await oauthConfig.authenticateCaller({
        headers: { Cookie: 'sb-dwhjoiebzwnjdpcvcwvs-auth-token=base64-NOT_JSON' },
      });
      assert.strictEqual(malformedCookie.authenticated, false);
      assert.strictEqual(malformedCookie.error, 'MISSING_TOKEN');

      const expiredJwt = await oauthConfig.authenticateCaller({
        headers: { Authorization: 'Bearer expired.or.forged.jwt' },
      });
      assert.strictEqual(expiredJwt.authenticated, false);
      assert.strictEqual(expiredJwt.error, 'INVALID_TOKEN');

      oauthConfig.setTestAuthHttpsInterceptor(async () => {
        throw new Error('HTTPS_REQUEST_TIMEOUT');
      });
      const timeoutRes = await oauthConfig.authenticateCaller({
        headers: { Authorization: 'Bearer valid.format.jwt' },
      });
      assert.strictEqual(timeoutRes.authenticated, false);
      assert.strictEqual(timeoutRes.error, 'AUTH_FAILED');
    } finally {
      fixture.teardown();
    }
  });

  // 7. Unknown roles, inactive/missing/null/malformed memberships, and empty roles are denied (zero STAFF/active fallback)
  await test('7. Missing/null/malformed/suspended/invited memberships and unknown/legacy/empty roles fail closed', async () => {
    const fixture = installOAuthTestAuthFixture(oauthConfig);
    try {
      const uSeq = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      let n = 1;
      for (const badStatus of ['suspended', 'invited', 'deactivated', null, '', '   ', 'ACTIVE_LEGACY', 1, true]) {
        const tok = fixture.issueFixtureJwt({
          id: uSeq(n++),
          memberships: [{ tenant_id: '11111111-1111-4111-8111-111111111111', role: 'SUPER_ADMIN', status: badStatus }],
        });
        const res = await oauthConfig.authenticateCaller({ headers: { Authorization: `Bearer ${tok}` } });
        assert.strictEqual(res.authenticated, false, `Status ${String(badStatus)} must fail closed`);
        assert.strictEqual(res.error, 'NO_ACTIVE_MEMBERSHIP');
      }

      // Missing status property entirely AND explicit undefined status
      for (const row of [
        { tenant_id: '11111111-1111-4111-8111-111111111111', role: 'SUPER_ADMIN' },
        { tenant_id: '11111111-1111-4111-8111-111111111111', role: 'SUPER_ADMIN', status: undefined },
      ]) {
        const tok = fixture.issueFixtureJwt({ id: uSeq(n++), memberships: [row] });
        const res = await oauthConfig.authenticateCaller({ headers: { Authorization: `Bearer ${tok}` } });
        assert.strictEqual(res.authenticated, false, 'Missing/undefined status must fail closed');
        assert.strictEqual(res.error, 'NO_ACTIVE_MEMBERSHIP');
      }

      for (const badRole of ['ADMIN', 'ADMINISTRATOR', 'OWNER', '', 'GUEST', null, undefined, 42]) {
        const tok = fixture.issueFixtureJwt({
          id: uSeq(n++),
          memberships: [{ tenant_id: '11111111-1111-4111-8111-111111111111', role: badRole, status: 'active' }],
        });
        const res = await oauthConfig.authenticateCaller({ headers: { Authorization: `Bearer ${tok}` } });
        assert.strictEqual(res.authenticated, false, `Role ${String(badRole)} must fail closed`);
        assert.strictEqual(res.error, 'INVALID_ROLE');
      }

      // Malformed non-UUID callerUser.id rejected
      const badIdTok = fixture.issueFixtureJwt({ id: 'usr_non_uuid', status: 'active', role: 'SUPER_ADMIN' });
      const badIdRes = await oauthConfig.authenticateCaller({ headers: { Authorization: `Bearer ${badIdTok}` } });
      assert.strictEqual(badIdRes.authenticated, false);
      assert.strictEqual(badIdRes.error, 'INVALID_IDENTITY');

      // Duplicate active membership rows for same tenant rejected (AMBIGUOUS_MEMBERSHIP)
      const dupTok = fixture.issueFixtureJwt({
        id: uSeq(n++),
        memberships: [
          { tenant_id: '11111111-1111-4111-8111-111111111111', role: 'STAFF', status: 'active' },
          { tenant_id: '11111111-1111-4111-8111-111111111111', role: 'SUPER_ADMIN', status: 'active' },
        ],
      });
      const dupRes = await oauthConfig.authenticateCaller({ headers: { Authorization: `Bearer ${dupTok}` } });
      assert.strictEqual(dupRes.authenticated, false);
      assert.strictEqual(dupRes.error, 'AMBIGUOUS_MEMBERSHIP');

      // Pagination truncation AND missing/unknown/malformed Content-Range fail closed (MEMBERSHIP_RESULT_INCOMPLETE)
      for (const badHeaders of [
        { 'content-range': '0-0/2' },
        { 'content-range': '0-0/*' },
        { 'content-range': '1-1/2' },
        { 'content-range': '' },
        { 'content-range': 'invalid' },
      ]) {
        const truncTok = fixture.issueFixtureJwt({
          id: uSeq(n++),
          memberships: [{ tenant_id: '11111111-1111-4111-8111-111111111111', role: 'SUPER_ADMIN', status: 'active' }],
          responseHeaders: badHeaders,
        });
        const truncRes = await oauthConfig.authenticateCaller({ headers: { Authorization: `Bearer ${truncTok}` } });
        assert.strictEqual(truncRes.authenticated, false, `Headers ${JSON.stringify(badHeaders)} must fail closed`);
        assert.strictEqual(truncRes.error, 'MEMBERSHIP_RESULT_INCOMPLETE');
      }

      // Completely absent Content-Range header (bypassing fixture default) fails closed
      const noHeaderTok = fixture.issueFixtureJwt({
        id: uSeq(n++),
        memberships: [{ tenant_id: '11111111-1111-4111-8111-111111111111', role: 'SUPER_ADMIN', status: 'active' }],
      });
      oauthConfig.setTestAuthHttpsInterceptor(async (url) => {
        if (url.includes('/auth/v1/user')) {
          return { status: 200, headers: {}, body: { id: '99999999-0000-4000-8000-000000000001' } };
        }
        return {
          status: 200,
          headers: {},
          body: [{ tenant_id: '11111111-1111-4111-8111-111111111111', role: 'SUPER_ADMIN', status: 'active' }],
        };
      });
      const noHeaderRes = await oauthConfig.authenticateCaller({ headers: { Authorization: `Bearer ${noHeaderTok}` } });
      assert.strictEqual(noHeaderRes.authenticated, false);
      assert.strictEqual(noHeaderRes.error, 'MEMBERSHIP_RESULT_INCOMPLETE');
    } finally {
      fixture.teardown();
    }
  });

  // 8. Cross-tenant override, malformed selectors, conflicting selectors & ambiguous multi-tenant context fail closed
  await test('8. Cross-tenant, malformed, and conflicting tenant selectors fail closed; ambiguous multi-tenant requires explicit tenant', async () => {
    const fixture = installOAuthTestAuthFixture(oauthConfig);
    try {
      const T1 = '11111111-1111-4111-8111-111111111111';
      const T2 = '22222222-2222-4222-8222-222222222222';
      const singleTok = fixture.issueFixtureJwt({
        id: '20000000-0000-4000-8000-000000000001',
        tenantId: T1,
        role: 'SUPER_ADMIN',
      });
      const mismatch = await oauthConfig.authenticateCaller({
        headers: {
          Authorization: `Bearer ${singleTok}`,
          'x-tenant-id': T2,
        },
      });
      assert.strictEqual(mismatch.authenticated, false);
      assert.strictEqual(mismatch.error, 'TENANT_MISMATCH');

      // Malformed selectors
      for (const badReq of [
        { headers: { Authorization: `Bearer ${singleTok}`, 'x-tenant-id': 'not-a-uuid' } },
        { headers: { Authorization: `Bearer ${singleTok}`, 'x-tenant-id': '   ' } },
        { headers: { Authorization: `Bearer ${singleTok}`, 'x-tenant-id': [T1, T1] } },
        { headers: { Authorization: `Bearer ${singleTok}` }, url: '/api/auth/google/status?tenant_id=bad' },
      ]) {
        const r = await oauthConfig.authenticateCaller(badReq);
        assert.strictEqual(r.authenticated, false);
        assert.strictEqual(r.error, 'INVALID_TENANT_SELECTOR');
      }

      // Conflicting selectors across header vs query vs URL
      for (const conflictReq of [
        { headers: { Authorization: `Bearer ${singleTok}`, 'x-tenant-id': T1 }, query: { tenant_id: T2 } },
        { headers: { Authorization: `Bearer ${singleTok}`, 'x-tenant-id': T1 }, url: `/api/auth/google/status?tenantId=${T2}` },
        { headers: { Authorization: `Bearer ${singleTok}` }, url: `/api/auth/google/status?tenant_id=${T1}&tenantId=${T2}` },
      ]) {
        const r = await oauthConfig.authenticateCaller(conflictReq);
        assert.strictEqual(r.authenticated, false);
        assert.strictEqual(r.error, 'CONFLICTING_TENANT_SELECTORS');
      }

      const multiTok = fixture.issueFixtureJwt({
        id: '20000000-0000-4000-8000-000000000002',
        memberships: [
          { tenant_id: T1, role: 'STAFF', status: 'active' },
          { tenant_id: T2, role: 'SUPER_ADMIN', status: 'active' },
        ],
      });
      const ambiguous = await oauthConfig.authenticateCaller({
        headers: { Authorization: `Bearer ${multiTok}` },
      });
      assert.strictEqual(ambiguous.authenticated, false);
      assert.strictEqual(ambiguous.error, 'TENANT_SELECTION_REQUIRED');

      const selected = await oauthConfig.authenticateCaller({
        headers: {
          Authorization: `Bearer ${multiTok}`,
          'x-tenant-id': T2,
        },
      });
      assert.strictEqual(selected.authenticated, true);
      assert.strictEqual(selected.tenantId, T2);
      assert.strictEqual(selected.role, 'SUPER_ADMIN');
    } finally {
      fixture.teardown();
    }
  });

  // 9. Legitimate authenticated requests (Bearer & SSR Cookie) succeed across all 7 canonical roles
  await test('9. Valid Bearer and Supabase SSR cookie sessions resolve authoritative user, tenant, and canonical role', async () => {
    const fixture = installOAuthTestAuthFixture(oauthConfig);
    try {
      const roles = ['SUPER_ADMIN', 'FINANCE_MANAGER', 'FINANCE_STAFF', 'FINANCE_VIEWER', 'STAFF', 'FACILITATOR', 'STUDENT'];
      let idx = 1;
      for (const r of roles) {
        const tok = fixture.issueFixtureJwt({
          id: `30000000-0000-4000-8000-${String(idx++).padStart(12, '0')}`,
          role: r,
          tenantId: 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6',
        });
        const bearerRes = await oauthConfig.authenticateCaller({ headers: { Authorization: `Bearer ${tok}` } });
        assert.strictEqual(bearerRes.authenticated, true);
        assert.strictEqual(bearerRes.role, r);
        assert.strictEqual(bearerRes.tenantId, 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6');
      }

      const cookieUid = '30000000-0000-4000-8000-000000000099';
      const cookieTok = fixture.issueFixtureJwt({ id: cookieUid, role: 'SUPER_ADMIN' });
      const cookieRes = await oauthConfig.authenticateCaller({ headers: { Cookie: encodeCookieJwt(cookieTok) } });
      assert.strictEqual(cookieRes.authenticated, true);
      assert.strictEqual(cookieRes.user.id, cookieUid);
    } finally {
      fixture.teardown();
    }
  });

  // 10. All 4 affected route actions in api/auth/google/auth.js enforce the hardened authentication & RBAC
  await test('10. All 4 Google OAuth route actions (start, status, disconnect, verify-repository) reject mock tokens (401), enforce RBAC (403), and allow valid Super Admin', async () => {
    const savedClient = {
      GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    };
    process.env.GOOGLE_CLIENT_ID = 'hotfix_test_client_id.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'hotfix_test_client_secret';

    const fixture = installOAuthTestAuthFixture(oauthConfig);
    oauthConfig.setTestHttpsInterceptor(async (url, opts) => {
      if (url.includes('/rest/v1/oauth_states') && opts.method === 'POST') {
        return { status: 201, headers: {}, body: [{ state_token: 'ok' }] };
      }
      if (url.includes('/rest/v1/google_drive_connections')) {
        return { status: 200, headers: {}, body: [] };
      }
      return { status: 200, headers: {}, body: [] };
    });

    try {
      const actions = [
        { method: 'POST', url: '/api/auth/google/start', body: { connectionType: 'TENANT_CENTRAL' } },
        { method: 'GET', url: '/api/auth/google/status?connectionType=TENANT_CENTRAL' },
        { method: 'POST', url: '/api/auth/google/disconnect', body: { connectionType: 'TENANT_CENTRAL' } },
        { method: 'POST', url: '/api/auth/google/verify-repository', body: {} },
      ];

      // (a) Mock token rejected with 401 across ALL 4 actions
      for (const act of actions) {
        const { req, res } = makeReqRes({
          method: act.method,
          url: act.url,
          headers: { Authorization: 'Bearer test_valid_jwt' },
          body: act.body,
        });
        await googleAuthHandler(req, res);
        assert.strictEqual(res.statusCode, 401, `${act.url} must reject test_valid_jwt with 401, got ${res.statusCode}`);
      }

      // (b) Authenticated STAFF denied (403) on admin-restricted TENANT_CENTRAL mutations
      const staffTok = fixture.issueFixtureJwt({ id: '40000000-0000-4000-8000-000000000001', role: 'STAFF' });
      for (const restricted of [actions[0], actions[2], actions[3]]) {
        const { req, res } = makeReqRes({
          method: restricted.method,
          url: restricted.url,
          headers: { Authorization: `Bearer ${staffTok}` },
          body: restricted.body,
        });
        await googleAuthHandler(req, res);
        assert.strictEqual(res.statusCode, 403, `${restricted.url} must deny STAFF with 403, got ${res.statusCode}`);
      }

      // (c) Authenticated SUPER_ADMIN allowed on status & start
      const adminTok = fixture.issueFixtureJwt({ id: '40000000-0000-4000-8000-000000000002', role: 'SUPER_ADMIN' });
      const statusCall = makeReqRes({
        method: 'GET',
        url: '/api/auth/google/status?connectionType=TENANT_CENTRAL',
        headers: { Authorization: `Bearer ${adminTok}` },
      });
      await googleAuthHandler(statusCall.req, statusCall.res);
      assert.strictEqual(statusCall.res.statusCode, 200);
      assert.strictEqual(statusCall.res.json().connected, false);

      const startCall = makeReqRes({
        method: 'POST',
        url: 'http://localhost:3000/api/auth/google/start',
        headers: { host: 'localhost:3000', Authorization: `Bearer ${adminTok}` },
        body: { connectionType: 'TENANT_CENTRAL' },
      });
      await googleAuthHandler(startCall.req, startCall.res);
      assert.strictEqual(startCall.res.statusCode, 200);
      assert(startCall.res.json().authUrl.startsWith('https://accounts.google.com/'));
    } finally {
      oauthConfig.setTestHttpsInterceptor(null);
      fixture.teardown();
      for (const [k, v] of Object.entries(savedClient)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  console.log('\n======================================================================');
  console.log(` FR-04A HOTFIX SUMMARY: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log('======================================================================');

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
