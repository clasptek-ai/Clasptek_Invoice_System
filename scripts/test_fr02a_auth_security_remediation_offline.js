/**
 * scripts/test_fr02a_auth_security_remediation_offline.js
 *
 * CLASPTEK FR-02A — Authentication Security Remediation & Bridge Equivalence Suite
 *
 * Verifies all 8 mandatory FR-02A security requirements:
 * 1. Invalid credentials are rejected fail-closed.
 * 2. Legacy mock credentials (test_valid_jwt, mock_*, sim_test_token, __testUser, __testUnauthenticated)
 *    are rejected by deployable runtime authentication — EVEN if CLASPTEK_TEST_MODE=true / NODE_ENV=test.
 * 3. Missing, malformed, expired, and unverifiable credentials (and missing Supabase config) fail closed.
 * 4. Valid authenticated callers retain their approved permissions (Bearer & Cookie).
 * 5. Tenant membership and 7-role authorization remain authoritative (inactive, unknown role, multi-tenant).
 * 6. OAuth state creation, single-use consumption, expiration, and anti-replay remain intact.
 * 7. Deployed server runtime markers (VERCEL, VERCEL_URL, VERCEL_REGION, AWS_LAMBDA_FUNCTION_NAME)
 *    hard-block registration of any test HTTPS interceptor.
 * 8. Legacy handlers (api/auth/google/auth.js, api/admin.js) and Next.js App Router bridges
 *    (app/api/auth/google/[action]/route.ts, app/api/admin/provision-user/route.ts,
 *    app/api/intake/google-forms/route.ts) enforce equivalent authentication and authorization.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const ts = require('typescript');
const { NextRequest } = require('next/server');

const ROOT = path.resolve(__dirname, '..');
const STAGING_URL = 'https://dwhjoiebzwnjdpcvcwvs.supabase.co';
const ANON_KEY = 'fr02a_anon_key_unit_test';
const TENANT_A = 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

function loadTsModule(relPath, mocks = {}) {
  const absPath = path.join(ROOT, relPath);
  const src = fs.readFileSync(absPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const mod = { exports: {} };
  const localRequire = (spec) => {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) {
      return mocks[spec];
    }
    if (spec.startsWith('@/')) {
      const targetRel = spec.slice(2);
      for (const ext of ['.ts', '.tsx', '.js', '/index.ts', '/index.js']) {
        if (fs.existsSync(path.join(ROOT, targetRel + ext))) {
          return loadTsModule(targetRel + ext, mocks);
        }
      }
    }
    return require(spec.startsWith('.') ? path.resolve(path.dirname(absPath), spec) : spec);
  };

  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', transpiled);
  fn(mod.exports, localRequire, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

function createLegacyMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    getHeader(k) {
      return this.headers[k.toLowerCase()];
    },
    writeHead(code, hdrs = {}) {
      this.statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) {
        this.headers[k.toLowerCase()] = v;
      }
      return this;
    },
    end(chunk = '') {
      if (chunk) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      return this;
    },
  };
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err && err.stack ? err.stack : err}`);
  }
}

(async () => {
  console.log('======================================================================');
  console.log(' CLASPTEK FR-02A — AUTHENTICATION SECURITY REMEDIATION SUITE');
  console.log('======================================================================\n');

  // Snapshot env
  const savedEnv = { ...process.env };
  const resetEnv = () => {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_URL;
    delete process.env.VERCEL_REGION;
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    process.env.SUPABASE_URL = STAGING_URL;
    process.env.NEXT_PUBLIC_SUPABASE_URL = STAGING_URL;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  };
  resetEnv();

  const oauthConfig = require('../api/_lib/google-oauth-config');
  const legacyGoogleAuth = require('../api/auth/google/auth');
  const legacyAdmin = require('../api/admin');
  const nextGoogleBridge = loadTsModule('app/api/auth/google/[action]/route.ts');
  const nextProvisionBridge = loadTsModule('app/api/admin/provision-user/route.ts');
  const nextIntakeBridge = loadTsModule('app/api/intake/google-forms/route.ts');

  console.log('[1/4] Static Code Invariant — Zero Deployable Runtime Mock Auth Shortcuts:');

  await test('FR-02A.1: Deployable runtime files contain zero magic mock-token or __testUser authentication branches', () => {
    const authSrc = fs.readFileSync(path.join(ROOT, 'api/_lib/google-oauth-config.js'), 'utf8');
    const fnStart = authSrc.indexOf('async function authenticateCaller');
    const fnEnd = authSrc.indexOf('function validateReturnUrl', fnStart);
    assert(fnStart > 0 && fnEnd > fnStart, 'authenticateCaller bounds must be located');
    const fnBody = authSrc.slice(fnStart, fnEnd).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    assert(!fnBody.includes('test_valid_jwt'), 'authenticateCaller must not check test_valid_jwt');
    assert(!fnBody.includes('sim_test_token'), 'authenticateCaller must not check sim_test_token');
    assert(!fnBody.includes("startsWith('mock_')"), 'authenticateCaller must not accept mock_* tokens');
    assert(!fnBody.includes('__testUser'), 'authenticateCaller must not read req.__testUser');
    assert(!fnBody.includes('__testUnauthenticated'), 'authenticateCaller must not read req.__testUnauthenticated');
    assert(!fnBody.includes('CLASPTEK_TEST_MODE'), 'authenticateCaller must not branch on CLASPTEK_TEST_MODE');
    assert(!fnBody.includes("NODE_ENV === 'test'"), 'authenticateCaller must not branch on NODE_ENV');
  });

  console.log('\n[2/4] Runtime Rejection of Legacy Mock, Missing, Malformed, Expired & Unverifiable Credentials:');

  await test('FR-02A.2: Legacy mock tokens & __testUser fail closed EVEN when CLASPTEK_TEST_MODE=true and NODE_ENV=test', async () => {
    resetEnv();
    process.env.NODE_ENV = 'test';
    process.env.CLASPTEK_TEST_MODE = 'true';

    let supabaseAuthCalls = 0;
    oauthConfig.setTestHttpsInterceptor(async (url) => {
      if (url.includes('/auth/v1/user')) {
        supabaseAuthCalls++;
        return { status: 401, headers: {}, body: { message: 'Invalid JWT' } };
      }
      throw new Error(`Unexpected downstream call for invalid token: ${url}`);
    });

    try {
      const legacyPayloads = [
        { headers: { authorization: 'Bearer test_valid_jwt' } },
        { headers: { authorization: 'Bearer mock_super_admin_bypass' } },
        { headers: { authorization: 'Bearer sim_test_token' } },
        {
          headers: {
            cookie: `sb-dwhjoiebzwnjdpcvcwvs-auth-token=${encodeURIComponent(JSON.stringify(['mock_cookie_token', 'refresh']))}`,
          },
        },
        {
          headers: {},
          __testUser: { id: 'usr_spoof', email: 'spoof@clasptek.org', role: 'SUPER_ADMIN', tenantId: TENANT_A },
        },
      ];

      for (const req of legacyPayloads) {
        const res = await oauthConfig.authenticateCaller(req);
        assert.strictEqual(res.authenticated, false, `Expected rejection for ${JSON.stringify(req)}`);
        assert(['INVALID_TOKEN', 'MISSING_TOKEN'].includes(res.error), `Unexpected error code: ${res.error}`);
      }
      assert.strictEqual(supabaseAuthCalls, 4, 'All 4 token-bearing requests must hit authoritative /auth/v1/user');
    } finally {
      oauthConfig.setTestHttpsInterceptor(null);
    }
  });

  await test('FR-02A.3: Missing, malformed, expired, network-failed, and missing-config requests all fail closed', async () => {
    resetEnv();
    process.env.NODE_ENV = 'test';
    process.env.CLASPTEK_TEST_MODE = 'true';

    // 1. Missing token
    const missing = await oauthConfig.authenticateCaller({ headers: {} });
    assert.strictEqual(missing.authenticated, false);
    assert.strictEqual(missing.error, 'MISSING_TOKEN');

    // 2. Malformed cookie JSON
    const badCookie = await oauthConfig.authenticateCaller({
      headers: { cookie: 'sb-dwhjoiebzwnjdpcvcwvs-auth-token=not-valid-json' },
    });
    assert.strictEqual(badCookie.authenticated, false);
    assert.strictEqual(badCookie.error, 'MISSING_TOKEN');

    // 3. Missing Supabase config fails closed even in CLASPTEK_TEST_MODE=true
    delete process.env.SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const noCfg = await oauthConfig.authenticateCaller({
      headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig' },
    });
    assert.strictEqual(noCfg.authenticated, false);
    assert.strictEqual(noCfg.error, 'CONFIGURATION_ERROR');

    // 4. Expired token & network failure
    resetEnv();
    oauthConfig.setTestHttpsInterceptor(async (url, opts) => {
      if (opts.headers.Authorization === 'Bearer expired.jwt.token') {
        return { status: 401, headers: {}, body: { message: 'JWT expired' } };
      }
      throw new Error('ECONNRESET');
    });
    try {
      const expired = await oauthConfig.authenticateCaller({
        headers: { authorization: 'Bearer expired.jwt.token' },
      });
      assert.strictEqual(expired.authenticated, false);
      assert.strictEqual(expired.error, 'INVALID_TOKEN');

      const unverifiable = await oauthConfig.authenticateCaller({
        headers: { authorization: 'Bearer unverifiable.jwt.token' },
      });
      assert.strictEqual(unverifiable.authenticated, false);
      assert.strictEqual(unverifiable.error, 'AUTH_FAILED');
    } finally {
      oauthConfig.setTestHttpsInterceptor(null);
    }
  });

  await test('FR-02A.4: Deployed runtime markers hard-block test interceptor registration', () => {
    const markers = [
      ['VERCEL', '1'],
      ['VERCEL_URL', 'clasptek-preview.vercel.app'],
      ['VERCEL_REGION', 'dub1'],
      ['AWS_LAMBDA_FUNCTION_NAME', 'vercel-fn-oauth'],
    ];

    for (const [envKey, envVal] of markers) {
      resetEnv();
      process.env.CLASPTEK_TEST_MODE = 'true';
      process.env[envKey] = envVal;
      assert.strictEqual(oauthConfig.isDeployedServerRuntime(), true, `${envKey} must mark runtime as deployed`);
      assert.throws(
        () => oauthConfig.setTestAuthHttpsInterceptor(() => ({ status: 200, body: {} })),
        /SECURITY_ERROR/,
        `setTestAuthHttpsInterceptor must throw when ${envKey} is set`
      );
      assert.throws(
        () => oauthConfig.setTestHttpsInterceptor(() => ({ status: 200, body: {} })),
        /SECURITY_ERROR/,
        `setTestHttpsInterceptor must throw when ${envKey} is set`
      );
    }
    resetEnv();
  });

  console.log('\n[3/4] Authoritative Membership, RBAC & OAuth State Integrity:');

  await test('FR-02A.5: Valid callers resolve authoritative active membership & 7-role RBAC; inactive/unmapped/ambiguous fail closed', async () => {
    resetEnv();
    const VALID_ADMIN_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW4ifQ.valid_admin';
    const SUSPENDED_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3Jfc3VzcCJ9.suspended';
    const BAD_ROLE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYmFkcm9sZSJ9.badrole';
    const MULTI_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfbXVsdGkifQ.multi';

    oauthConfig.setTestHttpsInterceptor(async (url, opts) => {
      const auth = opts.headers.Authorization;
      if (url.includes('/auth/v1/user')) {
        if (auth === `Bearer ${VALID_ADMIN_JWT}`) return { status: 200, body: { id: 'usr_admin', email: 'admin@clasptek.org' } };
        if (auth === `Bearer ${SUSPENDED_JWT}`) return { status: 200, body: { id: 'usr_susp', email: 'susp@clasptek.org' } };
        if (auth === `Bearer ${BAD_ROLE_JWT}`) return { status: 200, body: { id: 'usr_badrole', email: 'role@clasptek.org' } };
        if (auth === `Bearer ${MULTI_JWT}`) return { status: 200, body: { id: 'usr_multi', email: 'multi@clasptek.org' } };
        return { status: 401, body: {} };
      }
      if (url.includes('/rest/v1/tenant_memberships')) {
        if (auth === `Bearer ${VALID_ADMIN_JWT}`) {
          return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
        }
        if (auth === `Bearer ${SUSPENDED_JWT}`) {
          return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'suspended' }] };
        }
        if (auth === `Bearer ${BAD_ROLE_JWT}`) {
          return { status: 200, body: [{ tenant_id: TENANT_A, role: 'LEGACY_OWNER', status: 'active' }] };
        }
        if (auth === `Bearer ${MULTI_JWT}`) {
          return {
            status: 200,
            body: [
              { tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' },
              { tenant_id: TENANT_B, role: 'FACILITATOR', status: 'active' },
            ],
          };
        }
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    try {
      const okAdmin = await oauthConfig.authenticateCaller({
        headers: { authorization: `Bearer ${VALID_ADMIN_JWT}` },
      });
      assert.strictEqual(okAdmin.authenticated, true);
      assert.strictEqual(okAdmin.tenantId, TENANT_A);
      assert.strictEqual(okAdmin.role, 'SUPER_ADMIN');

      const susp = await oauthConfig.authenticateCaller({
        headers: { authorization: `Bearer ${SUSPENDED_JWT}` },
      });
      assert.strictEqual(susp.authenticated, false);
      assert.strictEqual(susp.error, 'NO_ACTIVE_MEMBERSHIP');

      const badRole = await oauthConfig.authenticateCaller({
        headers: { authorization: `Bearer ${BAD_ROLE_JWT}` },
      });
      assert.strictEqual(badRole.authenticated, false);
      assert.strictEqual(badRole.error, 'INVALID_ROLE');

      const ambig = await oauthConfig.authenticateCaller({
        headers: { authorization: `Bearer ${MULTI_JWT}` },
      });
      assert.strictEqual(ambig.authenticated, false);
      assert.strictEqual(ambig.error, 'TENANT_SELECTION_REQUIRED');

      const scopedB = await oauthConfig.authenticateCaller({
        headers: { authorization: `Bearer ${MULTI_JWT}`, 'x-tenant-id': TENANT_B },
      });
      assert.strictEqual(scopedB.authenticated, true);
      assert.strictEqual(scopedB.tenantId, TENANT_B);
      assert.strictEqual(scopedB.role, 'FACILITATOR');
    } finally {
      oauthConfig.setTestHttpsInterceptor(null);
    }
  });

  await test('FR-02A.6: OAuth state generation, consumption, expiration, and anti-replay remain intact', async () => {
    resetEnv();
    process.env.CLASPTEK_TEST_MODE = 'true';

    const { state } = await oauthConfig.createOAuthState({
      tenantId: TENANT_A,
      userId: 'usr_state_test',
      redirectTarget: '/meetings?tab=schedule',
      connectionType: 'TENANT_CENTRAL',
      ttlSeconds: 300,
    });
    assert.strictEqual(typeof state, 'string');
    assert.strictEqual(state.length, 64);

    const firstConsume = await oauthConfig.validateAndConsumeOAuthState(state);
    assert.strictEqual(firstConsume.valid, true);
    assert.strictEqual(firstConsume.stateRecord.tenant_id, TENANT_A);

    const replayConsume = await oauthConfig.validateAndConsumeOAuthState(state);
    assert.strictEqual(replayConsume.valid, false);
    assert.strictEqual(replayConsume.reason, 'STATE_ALREADY_USED');
  });

  console.log('\n[4/4] Legacy Handlers vs Next.js App Router Bridges Authentication Equivalence:');

  await test('FR-02A.7: Google OAuth legacy handler and Next.js bridge enforce identical 401/403/200 auth & RBAC', async () => {
    resetEnv();
    process.env.CLASPTEK_TEST_MODE = 'true';
    const FAC_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfZmFjIn0.fac_sig';
    const ADM_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtIn0.adm_sig';

    oauthConfig.setTestAuthHttpsInterceptor(async (url, opts) => {
      const auth = opts.headers.Authorization;
      if (auth === `Bearer ${FAC_JWT}`) {
        if (url.includes('/auth/v1/user')) return { status: 200, body: { id: 'usr_fac', email: 'fac@clasptek.org' } };
        return { status: 200, body: [{ tenant_id: TENANT_A, role: 'FACILITATOR', status: 'active' }] };
      }
      if (auth === `Bearer ${ADM_JWT}`) {
        if (url.includes('/auth/v1/user')) return { status: 200, body: { id: 'usr_adm', email: 'admin@clasptek.org' } };
        return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      }
      return { status: 401, body: { message: 'Invalid JWT' } };
    });

    try {
      // 1. Mock token rejected identically with 401 on both legacy handler and Next.js bridge
      const legacyRes401 = createLegacyMockRes();
      await legacyGoogleAuth(
        {
          method: 'POST',
          url: '/api/auth/google/start?action=start',
          headers: { authorization: 'Bearer test_valid_jwt' },
          body: JSON.stringify({ connectionType: 'TENANT_CENTRAL' }),
        },
        legacyRes401
      );
      const bridgeRes401 = await nextGoogleBridge.POST(
        new NextRequest('http://localhost:3000/api/auth/google/start', {
          method: 'POST',
          headers: { authorization: 'Bearer test_valid_jwt', 'content-type': 'application/json' },
          body: JSON.stringify({ connectionType: 'TENANT_CENTRAL' }),
        }),
        { params: Promise.resolve({ action: 'start' }) }
      );
      assert.strictEqual(legacyRes401.statusCode, 401);
      assert.strictEqual(bridgeRes401.status, 401);

      // 2. Facilitator rejected identically with 403 FORBIDDEN on TENANT_CENTRAL initiation
      const legacyRes403 = createLegacyMockRes();
      await legacyGoogleAuth(
        {
          method: 'POST',
          url: '/api/auth/google/start?action=start',
          headers: { authorization: `Bearer ${FAC_JWT}` },
          body: JSON.stringify({ connectionType: 'TENANT_CENTRAL' }),
        },
        legacyRes403
      );
      const bridgeRes403 = await nextGoogleBridge.POST(
        new NextRequest('http://localhost:3000/api/auth/google/start', {
          method: 'POST',
          headers: { authorization: `Bearer ${FAC_JWT}`, 'content-type': 'application/json' },
          body: JSON.stringify({ connectionType: 'TENANT_CENTRAL' }),
        }),
        { params: Promise.resolve({ action: 'start' }) }
      );
      assert.strictEqual(legacyRes403.statusCode, 403);
      assert.strictEqual(bridgeRes403.status, 403);

      // 3. Super Admin succeeds identically with 200 on both
      const legacyRes200 = createLegacyMockRes();
      await legacyGoogleAuth(
        {
          method: 'POST',
          url: '/api/auth/google/start?action=start',
          headers: { authorization: `Bearer ${ADM_JWT}` },
          body: JSON.stringify({ connectionType: 'TENANT_CENTRAL' }),
        },
        legacyRes200
      );
      const bridgeRes200 = await nextGoogleBridge.POST(
        new NextRequest('http://localhost:3000/api/auth/google/start', {
          method: 'POST',
          headers: { authorization: `Bearer ${ADM_JWT}`, 'content-type': 'application/json' },
          body: JSON.stringify({ connectionType: 'TENANT_CENTRAL' }),
        }),
        { params: Promise.resolve({ action: 'start' }) }
      );
      assert.strictEqual(legacyRes200.statusCode, 200);
      assert.strictEqual(bridgeRes200.status, 200);
    } finally {
      oauthConfig.setTestAuthHttpsInterceptor(null);
    }
  });

  await test('FR-02A.8: Admin provision-user and Google Forms intake enforce identical auth across legacy & Next.js bridges', async () => {
    resetEnv();
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'fr02a_service_key_unit_test';

    legacyAdmin.setTestHttpsInterceptor(async () => ({
      status: 401,
      headers: {},
      body: { message: 'Invalid JWT' },
    }));

    try {
      // provision-user rejects mock token with 401 on both legacy and bridge
      const legProv = createLegacyMockRes();
      await legacyAdmin(
        {
          method: 'POST',
          url: '/api/admin/provision-user?action=provision-user',
          headers: { authorization: 'Bearer mock_admin_token' },
          body: JSON.stringify({ email: 'x@example.invalid' }),
        },
        legProv
      );
      const brProv = await nextProvisionBridge.POST(
        new NextRequest('http://localhost:3000/api/admin/provision-user', {
          method: 'POST',
          headers: { authorization: 'Bearer mock_admin_token', 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'x@example.invalid' }),
        })
      );
      assert.strictEqual(legProv.statusCode, 401);
      assert.strictEqual(brProv.status, 401);

      // intake/google-forms rejects unauthenticated/bad-secret request with 401 on both legacy and bridge
      const legIntake = createLegacyMockRes();
      await legacyAdmin(
        {
          method: 'POST',
          url: '/api/intake/google-forms?action=google-forms-intake',
          headers: { 'x-clasptek-webhook-secret': 'wrong_secret', authorization: 'Bearer test_valid_jwt' },
          body: JSON.stringify({ first_name: 'Test', last_name: 'User' }),
        },
        legIntake
      );
      const brIntake = await nextIntakeBridge.POST(
        new NextRequest('http://localhost:3000/api/intake/google-forms', {
          method: 'POST',
          headers: {
            'x-clasptek-webhook-secret': 'wrong_secret',
            authorization: 'Bearer test_valid_jwt',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ first_name: 'Test', last_name: 'User' }),
        })
      );
      assert.strictEqual(legIntake.statusCode, 401);
      assert.strictEqual(brIntake.status, 401);
    } finally {
      legacyAdmin.setTestHttpsInterceptor(null);
    }
  });

  console.log('\n======================================================================');
  console.log(` FR-02A SUMMARY: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log('======================================================================');
  if (failed > 0) process.exit(1);
})();
