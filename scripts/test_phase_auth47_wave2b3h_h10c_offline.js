/**
 * CLASPTEK AUTH-47 — Wave 2B-3D.3H.10C Database-Free Application Regression Suite
 * Path: scripts/test_phase_auth47_wave2b3h_h10c_offline.js
 *
 * Tests actual changed application code across:
 *   1. Multi-tenant server & client membership resolution (lib/auth/server.ts, lib/auth/context.tsx)
 *   2. Google OAuth initiation & callback preservation (api/_lib/google-oauth-config.js, api/auth/google/callback.js)
 *   3. Legacy user provisioning (api/admin.js handleProvisionUser)
 *   4. Legacy personnel deletion & global Auth identity protection (api/admin.js handleDeletePersonnel)
 *   5. Google Forms intake contract & timing-safe webhook auth (api/admin.js handleGoogleFormsIntake)
 *   6. Finance audit log D1 compatibility & Gate 1B preservation checks
 *
 * Strictly database-free and offline: zero live Supabase, PostgreSQL, Google, or Vercel access.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require('typescript');

const REPO_ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function runTest(group, name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS|${group}|${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL|${group}|${name}|${err && err.message ? err.message : String(err)}`);
  }
}

function createMockReqRes({ method = 'POST', url = '/api/admin', headers = {}, body = {}, query = {} }) {
  const req = { method, url, headers, body, query };
  const resHeaders = {};
  let endedBody = '';
  const res = {
    statusCode: 200,
    headers: resHeaders,
    setHeader(k, v) { resHeaders[String(k).toLowerCase()] = v; },
    writeHead(code, hdrs) {
      this.statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          resHeaders[String(k).toLowerCase()] = v;
        }
      }
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) endedBody += String(chunk);
    },
    getBodyText() { return endedBody; },
    getJson() { return JSON.parse(endedBody || '{}'); }
  };
  return { req, res };
}

/**
 * Compile and load pure TypeScript auth helpers directly from actual source files
 * (types/auth.ts, lib/auth/server.ts, lib/auth/context.tsx) without touching any DB.
 */
function loadActualTsAuthHelpers() {
  const typesAuthSrc = fs.readFileSync(path.join(REPO_ROOT, 'types', 'auth.ts'), 'utf8');
  const typesAuthJs = ts.transpileModule(typesAuthSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  }).outputText;
  const typesMod = { exports: {} };
  vm.runInNewContext(typesAuthJs, { module: typesMod, exports: typesMod.exports, require });

  const serverSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'auth', 'server.ts'), 'utf8');
  const serverJs = ts.transpileModule(serverSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  }).outputText;
  const serverMod = { exports: {} };
  const mockServerRequire = (spec) => {
    if (spec === '@/types/auth') return typesMod.exports;
    if (spec === 'next/server') return { NextRequest: class {}, NextResponse: { json: (b, init) => ({ body: b, status: init?.status || 200 }) } };
    if (spec === '@/lib/supabase/server') return { createServerClient: async () => { throw new Error('DB not used in unit helper test'); } };
    return require(spec);
  };
  vm.runInNewContext(serverJs, { module: serverMod, exports: serverMod.exports, require: mockServerRequire });

  const contextSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'auth', 'context.tsx'), 'utf8');
  const contextJs = ts.transpileModule(contextSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React }
  }).outputText;
  const contextMod = { exports: {} };
  const mockContextRequire = (spec) => {
    if (spec === '@/types/auth') return typesMod.exports;
    if (spec === '@/lib/supabase/client') return { getSupabaseBrowserClient: () => null };
    if (spec === 'react') return { createContext: () => ({}), useCallback: f => f, useContext: () => null, useEffect: () => {}, useMemo: f => f(), useState: v => [v, () => {}] };
    return require(spec);
  };
  vm.runInNewContext(contextJs, { module: contextMod, exports: contextMod.exports, require: mockContextRequire });

  return {
    typesAuth: typesMod.exports,
    resolveAuthoritativeMembership: serverMod.exports.resolveAuthoritativeMembership,
    resolveClientMembershipFailClosed: contextMod.exports.resolveClientMembershipFailClosed,
    serverSrc,
    contextSrc
  };
}

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const USER_ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_NEW   = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FAKE_JWT   = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhYWFhYWFhYS1hYWFhLTRhYWEtOGFhYS1hYWFhYWFhYWFhYWEifQ.sig';

async function main() {
  // Set isolated staging-safe mock env (never contacts network; intercepted in-memory)
  process.env.SUPABASE_URL = 'https://dwhjoiebzwnjdpcvcwvs.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://dwhjoiebzwnjdpcvcwvs.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock_service_role_key_h10c';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'mock_anon_key_h10c';
  process.env.NODE_ENV = 'development';
  delete process.env.CLASPTEK_TEST_MODE;
  delete process.env.CLASPTEK_INTAKE_TENANT_ID;
  delete process.env.CLASPTEK_INTAKE_WEBHOOK_SECRET;

  const {
    resolveAuthoritativeMembership,
    resolveClientMembershipFailClosed,
    contextSrc
  } = loadActualTsAuthHelpers();

  const oauthLib = require(path.join(REPO_ROOT, 'api', '_lib', 'google-oauth-config.js'));
  const callbackHandler = require(path.join(REPO_ROOT, 'api', 'auth', 'google', 'callback.js'));
  const adminHandler = require(path.join(REPO_ROOT, 'api', 'admin.js'));
  const deletePersonnelWrapper = require(path.join(REPO_ROOT, 'api', 'admin', 'delete-personnel.js'));

  // ============================================================================
  // 1. AUTHENTICATION & MULTI-TENANT ISOLATION (lib/auth/server.ts & context.tsx)
  // ============================================================================
  await runTest('AUTH', '01_SingleTenantValidActive', () => {
    const res = resolveAuthoritativeMembership([{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }]);
    assert.strictEqual(res.role, 'Super Admin');
    assert.strictEqual(res.tenantId, TENANT_A);
  });

  await runTest('AUTH', '02_MultiTenantExplicitSelectionAndCrossTenantRoleDiff', () => {
    const rows = [
      { tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' },
      { tenant_id: TENANT_B, role: 'STAFF', status: 'active' }
    ];
    const rA = resolveAuthoritativeMembership(rows, TENANT_A);
    const rB = resolveAuthoritativeMembership(rows, TENANT_B);
    assert.strictEqual(rA.role, 'Super Admin');
    assert.strictEqual(rA.tenantId, TENANT_A);
    assert.strictEqual(rB.role, 'Staff');
    assert.strictEqual(rB.tenantId, TENANT_B);
  });

  await runTest('AUTH', '03_MultiTenantMissingSelectionFailsClosed', () => {
    const rows = [
      { tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' },
      { tenant_id: TENANT_B, role: 'STAFF', status: 'active' }
    ];
    assert.strictEqual(resolveAuthoritativeMembership(rows, null), null);
    assert.strictEqual(resolveClientMembershipFailClosed(rows, null), null);
  });

  await runTest('AUTH', '04_UnauthorizedTenantSelectionFailsClosed', () => {
    const rows = [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }];
    assert.strictEqual(resolveAuthoritativeMembership(rows, TENANT_C), null);
    assert.strictEqual(resolveClientMembershipFailClosed(rows, TENANT_C), null);
  });

  await runTest('AUTH', '05_ZeroSuspendedInvitedAndUnknownRoleFailClosed', () => {
    assert.strictEqual(resolveAuthoritativeMembership([]), null);
    assert.strictEqual(resolveAuthoritativeMembership([{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'suspended' }]), null);
    assert.strictEqual(resolveAuthoritativeMembership([{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'invited' }]), null);
    assert.strictEqual(resolveAuthoritativeMembership([{ tenant_id: TENANT_A, role: 'ADMIN', status: 'active' }]), null);
    assert.strictEqual(resolveClientMembershipFailClosed([{ tenant_id: TENANT_A, role: 'ADMINISTRATOR', status: 'active' }]), null);
  });

  await runTest('AUTH', '06_ClientContextHasZeroMaybeSingleAndZeroMetadataRoleFallback', () => {
    const codeOnly = contextSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.strictEqual(codeOnly.includes('.maybeSingle('), false, 'context.tsx executable code must not use .maybeSingle()');
    assert.strictEqual(codeOnly.includes('user_metadata?.role'), false, 'context.tsx executable code must not trust user_metadata.role');
  });

  // ============================================================================
  // 2. GOOGLE OAUTH INITIATION & CALLBACK PRESERVATION
  // ============================================================================
  await runTest('OAUTH', '07_AuthenticateCallerUsesUserJwtNeverServiceRoleOnMemberships', async () => {
    const calls = [];
    oauthLib.setTestHttpsInterceptor((url, opts) => {
      calls.push({ url, headers: opts.headers });
      if (url.includes('/auth/v1/user')) {
        return { status: 200, body: { id: USER_ADMIN, email: 'admin@clasptek.org' } };
      }
      if (url.includes('/rest/v1/tenant_memberships')) {
        assert.strictEqual(opts.headers.Authorization, `Bearer ${FAKE_JWT}`, 'Must use caller JWT, never service_role');
        assert.strictEqual(opts.headers.apikey, 'mock_anon_key_h10c', 'Must use anonKey');
        return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    const r = await oauthLib.authenticateCaller({ headers: { authorization: `Bearer ${FAKE_JWT}` }, query: {} });
    assert.strictEqual(r.authenticated, true);
    assert.strictEqual(r.tenantId, TENANT_A);
    assert.strictEqual(r.role, 'SUPER_ADMIN');
    assert.strictEqual(calls.length, 2);
  });

  await runTest('OAUTH', '08_AuthenticateCallerMultiTenantMissingAndInvalidSelectionFailClosed', async () => {
    oauthLib.setTestHttpsInterceptor((url) => {
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships')) {
        return {
          status: 200,
          body: [
            { tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' },
            { tenant_id: TENANT_B, role: 'STAFF', status: 'active' }
          ]
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    const missing = await oauthLib.authenticateCaller({ headers: { authorization: `Bearer ${FAKE_JWT}` }, query: {} });
    assert.strictEqual(missing.authenticated, false);
    assert.strictEqual(missing.error, 'TENANT_SELECTION_REQUIRED');

    const badTenant = await oauthLib.authenticateCaller({ headers: { authorization: `Bearer ${FAKE_JWT}`, 'x-tenant-id': TENANT_C }, query: {} });
    assert.strictEqual(badTenant.authenticated, false);
    assert.strictEqual(badTenant.error, 'TENANT_MISMATCH');

    const okTenantB = await oauthLib.authenticateCaller({ headers: { authorization: `Bearer ${FAKE_JWT}`, 'x-tenant-id': TENANT_B }, query: {} });
    assert.strictEqual(okTenantB.authenticated, true);
    assert.strictEqual(okTenantB.tenantId, TENANT_B);
    assert.strictEqual(okTenantB.role, 'STAFF');
  });

  await runTest('OAUTH', '09_CallbackPreservedWithoutBrowserJwtAndZeroM1CoreTables', async () => {
    const coreTablesTouched = [];
    oauthLib.setTestHttpsInterceptor((url) => {
      if (/\/rest\/v1\/(tenants|profiles|tenant_memberships|finance_audit_log)/.test(url)) {
        coreTablesTouched.push(url);
      }
      if (url.includes('/rest/v1/oauth_states')) return { status: 200, body: [] };
      return { status: 200, body: {} };
    });
    const { req, res } = createMockReqRes({ method: 'GET', url: '/api/auth/google/callback?code=abc&state=invalid_state_123' });
    await callbackHandler(req, res);
    assert.strictEqual(res.statusCode, 302);
    assert(res.headers.location.includes('invalid_state'));
    assert.strictEqual(coreTablesTouched.length, 0, 'Callback must touch zero M1 core tables');
    oauthLib.setTestHttpsInterceptor(null);
  });

  // ============================================================================
  // 3. USER PROVISIONING (api/admin.js handleProvisionUser)
  // ============================================================================
  const validProvBody = {
    email: 'new.staff@clasptek.org',
    password: 'StrongPassword123!',
    fullName: 'Jane Tester',
    role: 'STAFF',
    employeeType: 'staff'
  };

  await runTest('PROVISION', '10_AuthorizedProvisionUsesAuthJwtForMembershipAndSyncsProfile', async () => {
    const log = [];
    adminHandler.setTestHttpsInterceptor((url, opts, payload) => {
      log.push({ method: opts.method, url, headers: opts.headers, payload });
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'GET') {
        assert.strictEqual(opts.headers.Authorization, `Bearer ${FAKE_JWT}`);
        return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      }
      if (url.includes('/rest/v1/tenants')) throw new Error('Must NEVER query tenants?limit=1');
      if (url.includes('/rest/v1/profiles') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/auth/v1/admin/users') && opts.method === 'GET') return { status: 200, body: { users: [] } };
      if (url.includes('/rest/v1/personnel') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'POST') return { status: 201, body: [payload] };
      if (url.includes('/rest/v1/idempotency_keys')) return { status: 200, body: [] };
      if (url.includes('/auth/v1/admin/users') && opts.method === 'POST') return { status: 200, body: { id: USER_NEW, email: validProvBody.email } };
      if (url.includes('/rest/v1/profiles') && opts.method === 'POST') {
        assert.strictEqual(opts.headers.Prefer, 'return=minimal');
        return { status: 201, body: '' };
      }
      if (url.includes('/rest/v1/personnel') && opts.method === 'POST') {
        return { status: 201, body: [{ id: payload.id, employee_id: payload.employee_id }] };
      }
      if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'POST') {
        assert.strictEqual(opts.headers.Authorization, `Bearer ${FAKE_JWT}`, 'Membership insert must use caller authenticated JWT');
        assert.strictEqual(opts.headers.Prefer, 'return=minimal');
        assert.strictEqual(payload.status, 'invited', 'Fail-closed FR-06B lifecycle requires initial membership status=invited');
        return { status: 201, body: '' };
      }
      if (url.includes('/rest/v1/rpc/activate_provisioned_user_with_audit') && opts.method === 'POST') {
        assert.strictEqual(opts.headers.Authorization, `Bearer ${FAKE_JWT}`, 'Activation RPC must use caller authenticated JWT');
        assert.strictEqual(payload.p_tenant_id, TENANT_A);
        assert.strictEqual(payload.p_target_user_id, USER_NEW);
        return { status: 200, body: { ok: true, status: 'active', tenant_id: TENANT_A, user_id: USER_NEW } };
      }
      return { status: 200, body: [] };
    });

    const { req, res } = createMockReqRes({
      url: '/api/admin/provision-user',
      headers: { authorization: `Bearer ${FAKE_JWT}`, 'x-idempotency-key': 'h10c-prov-valid-key' },
      body: validProvBody
    });
    await adminHandler(req, res);
    assert.strictEqual(res.statusCode, 201);
    const out = res.getJson();
    assert.strictEqual(out.success, true);
    assert.strictEqual(out.user.id, USER_NEW);
    assert(out.personnel && out.personnel.id);
    const profilePost = log.find(c => c.url.includes('/rest/v1/profiles') && c.method === 'POST');
    assert(profilePost, 'Expected profiles POST');
    assert.strictEqual(profilePost.payload.role, undefined, 'Profiles insert must not write role');
    assert.strictEqual(profilePost.payload.tenant_id, undefined, 'Profiles insert must not write tenant_id');
    assert(log.some(c => c.url.includes('/rest/v1/rpc/activate_provisioned_user_with_audit') && c.method === 'POST'), 'Expected atomic activation+audit RPC');
  });

  await runTest('PROVISION', '11_UnauthorizedRoleAndExistingGlobalIdentityProtected', async () => {
    adminHandler.setTestHttpsInterceptor((url, opts) => {
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships')) return { status: 200, body: [{ tenant_id: TENANT_A, role: 'STAFF', status: 'active' }] };
      throw new Error(`Unexpected ${url}`);
    });
    const r1 = createMockReqRes({ url: '/api/admin/provision-user', headers: { authorization: `Bearer ${FAKE_JWT}`, 'x-idempotency-key': 'h10c-prov-11-staff' }, body: validProvBody });
    await adminHandler(r1.req, r1.res);
    assert.strictEqual(r1.res.statusCode, 403);

    // Existing profile must return 409 and NEVER delete existing global auth user
    let authDeleteCalled = false;
    adminHandler.setTestHttpsInterceptor((url, opts) => {
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships')) return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      if (url.includes('/rest/v1/profiles') && opts.method === 'GET') return { status: 200, body: [{ id: USER_NEW, email: validProvBody.email }] };
      if (url.includes('/auth/v1/admin/users/') && opts.method === 'DELETE') authDeleteCalled = true;
      return { status: 200, body: [] };
    });
    const r2 = createMockReqRes({ url: '/api/admin/provision-user', headers: { authorization: `Bearer ${FAKE_JWT}`, 'x-idempotency-key': 'h10c-prov-11-exists' }, body: validProvBody });
    await adminHandler(r2.req, r2.res);
    assert.strictEqual(r2.res.statusCode, 409);
    assert.strictEqual(authDeleteCalled, false);
  });

  await runTest('PROVISION', '12_MembershipInsertFailureNotSwallowedAndCompensatesNewRecordsOnly', async () => {
    const compensated = [];
    adminHandler.setTestHttpsInterceptor((url, opts, payload) => {
      if (opts.method === 'DELETE') {
        compensated.push(url);
        return { status: 204, body: '' };
      }
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'GET') return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      if (url.includes('/rest/v1/profiles') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/auth/v1/admin/users') && opts.method === 'GET') return { status: 200, body: { users: [] } };
      if (url.includes('/rest/v1/personnel') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'POST') return { status: 201, body: [payload] };
      if (url.includes('/rest/v1/idempotency_keys')) return { status: 200, body: [] };
      if (url.includes('/auth/v1/admin/users') && opts.method === 'POST') return { status: 200, body: { id: USER_NEW, email: validProvBody.email } };
      if (url.includes('/rest/v1/profiles') && opts.method === 'POST') return { status: 201, body: '' };
      if (url.includes('/rest/v1/personnel') && opts.method === 'POST') return { status: 201, body: [{ id: payload.id }] };
      if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'POST') return { status: 403, body: { message: 'RLS denied' } };
      return { status: 200, body: [] };
    });

    const { req, res } = createMockReqRes({
      url: '/api/admin/provision-user',
      headers: { authorization: `Bearer ${FAKE_JWT}`, 'x-idempotency-key': 'h10c-prov-valid-key' },
      body: validProvBody
    });
    await adminHandler(req, res);
    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(res.getJson().code, 'MEMBERSHIP_INSERT_FAILED');
    assert(compensated.some(u => u.includes('/rest/v1/personnel')), 'Must compensate newly created personnel');
    assert(compensated.some(u => u.includes(`/rest/v1/profiles?id=eq.${USER_NEW}`)), 'Must compensate newly created profile');
    assert(compensated.some(u => u.includes(`/auth/v1/admin/users/${USER_NEW}`)), 'Must compensate newly created auth user');
  });

  await runTest('PROVISION', '12B_ProfileSyncFailureAndAuditFailurePropagateSafely', async () => {
    let authRolledBack = false;
    adminHandler.setTestHttpsInterceptor((url, opts, payload) => {
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'GET') return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      if (url.includes('/rest/v1/profiles') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/auth/v1/admin/users') && opts.method === 'GET') return { status: 200, body: { users: [] } };
      if (url.includes('/rest/v1/personnel') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'POST') return { status: 201, body: [payload] };
      if (url.includes('/rest/v1/idempotency_keys')) return { status: 200, body: [] };
      if (url.includes('/auth/v1/admin/users') && opts.method === 'POST') return { status: 200, body: { id: USER_NEW, email: validProvBody.email } };
      if (url.includes('/rest/v1/profiles') && opts.method === 'POST') return { status: 500, body: { message: 'profile err' } };
      if (url.includes(`/auth/v1/admin/users/${USER_NEW}`) && opts.method === 'DELETE') { authRolledBack = true; return { status: 204, body: '' }; }
      return { status: 200, body: [] };
    });
    const rProf = createMockReqRes({ url: '/api/admin/provision-user', headers: { authorization: `Bearer ${FAKE_JWT}`, 'x-idempotency-key': 'h10c-prov-12b-prof' }, body: validProvBody });
    await adminHandler(rProf.req, rProf.res);
    assert.strictEqual(rProf.res.statusCode, 500);
    assert.strictEqual(rProf.res.getJson().code, 'PROFILE_SYNC_FAILED');
    assert.strictEqual(authRolledBack, true);

    adminHandler.setTestHttpsInterceptor((url, opts, payload) => {
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'GET') return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      if (url.includes('/rest/v1/profiles') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/auth/v1/admin/users') && opts.method === 'GET') return { status: 200, body: { users: [] } };
      if (url.includes('/rest/v1/personnel') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'POST') return { status: 201, body: [payload] };
      if (url.includes('/rest/v1/idempotency_keys')) return { status: 200, body: [] };
      if (url.includes('/auth/v1/admin/users') && opts.method === 'POST') return { status: 200, body: { id: USER_NEW, email: validProvBody.email } };
      if (url.includes('/rest/v1/profiles') && opts.method === 'POST') return { status: 201, body: '' };
      if (url.includes('/rest/v1/personnel') && opts.method === 'POST') return { status: 201, body: [{ id: payload.id }] };
      if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'POST') return { status: 201, body: '' };
      if (url.includes('/rest/v1/rpc/activate_provisioned_user_with_audit') && opts.method === 'POST') return { status: 403, body: { message: 'audit denied' } };
      if (url.includes('/rest/v1/finance_audit_log') && opts.method === 'POST') return { status: 403, body: { message: 'audit denied' } };
      return { status: 200, body: [] };
    });
    const rAud = createMockReqRes({ url: '/api/admin/provision-user', headers: { authorization: `Bearer ${FAKE_JWT}`, 'x-idempotency-key': 'h10c-prov-12b-aud' }, body: validProvBody });
    await adminHandler(rAud.req, rAud.res);
    assert.strictEqual(rAud.res.statusCode, 500);
    assert.strictEqual(rAud.res.getJson().code, 'AUDIT_LOG_FAILED_AFTER_PROVISION');
  });

  // ============================================================================
  // 4. PERSONNEL DELETION & GLOBAL AUTH USER PROTECTION
  // ============================================================================
  await runTest('PERSONNEL', '13_LinkedPortalAccountBlocked409ZeroMembershipOrAuthDelete', async () => {
    let forbiddenCall = null;
    adminHandler.setTestHttpsInterceptor((url, opts) => {
      if (opts.method === 'DELETE' && (url.includes('tenant_memberships') || url.includes('/auth/v1/admin/users'))) {
        forbiddenCall = url;
      }
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships')) return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      if (url.includes('/rest/v1/personnel')) return { status: 200, body: [{ id: 'pers_1', full_name: 'Linked Staff', employee_id: 'CLP-STF-001', user_id: USER_NEW }] };
      return { status: 200, body: [] };
    });

    const { req, res } = createMockReqRes({
      url: '/api/admin/delete-personnel',
      headers: { authorization: `Bearer ${FAKE_JWT}` },
      body: { personnelId: 'pers_1' }
    });
    await deletePersonnelWrapper(req, res);
    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(res.getJson().code, 'LINKED_PORTAL_ACCOUNT_REQUIRES_SEPARATE_OFFBOARDING');
    assert.strictEqual(forbiddenCall, null);
  });

  await runTest('PERSONNEL', '14_UnlinkedZeroDependencyPersonnelDeletesSafelyWith7TableChecks', async () => {
    const depTablesChecked = [];
    let auditPrefer = null;
    adminHandler.setTestHttpsInterceptor((url, opts) => {
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships')) return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      if (url.includes('/rest/v1/personnel') && opts.method === 'GET') {
        return { status: 200, body: [{ id: 'pers_2', full_name: 'Unlinked Staff', employee_id: 'CLP-STF-002', user_id: null }] };
      }
      if (opts.method === 'GET') {
        for (const tbl of ['payslips', 'facilitator_sessions', 'facilitator_reports', 'training_sessions', 'meetings', 'cohorts', 'finance_audit_log']) {
          if (url.includes(`/rest/v1/${tbl}`)) {
            assert.strictEqual(opts.headers.Authorization, `Bearer ${FAKE_JWT}`, `${tbl} check must use authenticated JWT`);
            depTablesChecked.push(tbl);
            return { status: 200, body: [] };
          }
        }
      }
      if (url.includes('/rest/v1/personnel') && opts.method === 'DELETE') return { status: 200, body: [{ id: 'pers_2' }] };
      if (url.includes('/rest/v1/finance_audit_log') && opts.method === 'POST') {
        auditPrefer = opts.headers.Prefer;
        return { status: 201, body: '' };
      }
      throw new Error(`Unexpected ${opts.method} ${url}`);
    });

    const { req, res } = createMockReqRes({
      url: '/api/admin/delete-personnel',
      headers: { authorization: `Bearer ${FAKE_JWT}` },
      body: { personnelId: 'pers_2' }
    });
    await adminHandler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(depTablesChecked.length, 7);
    assert.strictEqual(auditPrefer, 'return=minimal');
    assert.strictEqual(res.getJson().deleted.auth_deleted, false);
  });

  await runTest('PERSONNEL', '15_DependencyErrorFailsClosed503AndExistingDependencyBlocks409', async () => {
    adminHandler.setTestHttpsInterceptor((url, opts) => {
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships')) return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      if (url.includes('/rest/v1/personnel')) return { status: 200, body: [{ id: 'pers_3', full_name: 'Dep Staff', user_id: null }] };
      if (url.includes('/rest/v1/meetings')) return { status: 500, body: { message: 'db error' } };
      return { status: 200, body: [] };
    });
    const r503 = createMockReqRes({ url: '/api/admin/delete-personnel', headers: { authorization: `Bearer ${FAKE_JWT}` }, body: { personnelId: 'pers_3' } });
    await adminHandler(r503.req, r503.res);
    assert.strictEqual(r503.res.statusCode, 503);

    adminHandler.setTestHttpsInterceptor((url) => {
      if (url.includes('/auth/v1/user')) return { status: 200, body: { id: USER_ADMIN } };
      if (url.includes('/rest/v1/tenant_memberships')) return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
      if (url.includes('/rest/v1/personnel')) return { status: 200, body: [{ id: 'pers_3', full_name: 'Dep Staff', user_id: null }] };
      if (url.includes('/rest/v1/meetings')) return { status: 200, body: [{ id: 'mtg_1' }] };
      return { status: 200, body: [] };
    });
    const r409 = createMockReqRes({ url: '/api/admin/delete-personnel', headers: { authorization: `Bearer ${FAKE_JWT}` }, body: { personnelId: 'pers_3' } });
    await adminHandler(r409.req, r409.res);
    assert.strictEqual(r409.res.statusCode, 409);
    assert.strictEqual(r409.res.getJson().code, 'DEPENDENCIES_EXIST');
  });

  // ============================================================================
  // 5. GOOGLE FORMS INTAKE CONTRACT & TIMING-SAFE WEBHOOK AUTH
  // ============================================================================
  await runTest('INTAKE', '16_TimingSafeSecretAndMissingIntakeTenantFailsClosed503', async () => {
    assert.strictEqual(adminHandler.timingSafeStringEqual('secret-abc', 'secret-abc'), true);
    assert.strictEqual(adminHandler.timingSafeStringEqual('secret-abc', 'secret-xyz'), false);
    assert.strictEqual(adminHandler.timingSafeStringEqual('short', 'much-longer-secret'), false);
    assert.strictEqual(adminHandler.timingSafeStringEqual('', ''), false);

    process.env.CLASPTEK_INTAKE_WEBHOOK_SECRET = 'wh_secret_h10c_test';
    delete process.env.CLASPTEK_INTAKE_TENANT_ID;

    const rBad = createMockReqRes({
      url: '/api/intake/google-forms',
      headers: { 'x-clasptek-webhook-secret': 'wrong_secret' },
      body: { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' }
    });
    await adminHandler(rBad.req, rBad.res);
    assert.strictEqual(rBad.res.statusCode, 401);

    const rNoTenant = createMockReqRes({
      url: '/api/intake/google-forms',
      headers: { 'x-clasptek-webhook-secret': 'wh_secret_h10c_test' },
      body: { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' }
    });
    await adminHandler(rNoTenant.req, rNoTenant.res);
    assert.strictEqual(rNoTenant.res.statusCode, 503);
    assert.strictEqual(rNoTenant.res.getJson().error, 'INTAKE_TENANT_NOT_CONFIGURED');
  });

  await runTest('INTAKE', '17_ValidWebhookCalls29ArgRpcAndNeverFallsBackToDirectInsert', async () => {
    process.env.CLASPTEK_INTAKE_WEBHOOK_SECRET = 'wh_secret_h10c_test';
    process.env.CLASPTEK_INTAKE_TENANT_ID = TENANT_A;

    // Cross-tenant client override rejected 403
    const rCross = createMockReqRes({
      url: '/api/intake/google-forms',
      headers: { 'x-clasptek-webhook-secret': 'wh_secret_h10c_test' },
      body: { tenantId: TENANT_B, firstName: 'Ada', lastName: 'Lovelace' }
    });
    await adminHandler(rCross.req, rCross.res);
    assert.strictEqual(rCross.res.statusCode, 403);

    // Valid webhook submission -> exact 29-arg payload (no p_tenant_id, no p_client_identifier, has p_honeypot)
    let capturedRpcPayload = null;
    adminHandler.setTestHttpsInterceptor((url, opts, payload) => {
      if (url.includes('/rest/v1/tenants')) throw new Error('Must NEVER query public.tenants');
      if (url.includes('/rest/v1/crm_intake_applications') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/rest/v1/rpc/submit_applicant_intake')) {
        capturedRpcPayload = payload;
        return { status: 200, body: { application_id: 'app_1', application_number: 'APP-2026-000101', status: 'NEW', is_replay: false } };
      }
      throw new Error(`Unexpected ${opts.method} ${url}`);
    });

    const rOk = createMockReqRes({
      url: '/api/intake/google-forms',
      headers: { 'x-clasptek-webhook-secret': 'wh_secret_h10c_test' },
      body: { responseId: 'gf_resp_1', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '08012345678' }
    });
    await adminHandler(rOk.req, rOk.res);
    assert.strictEqual(rOk.res.statusCode, 201);
    assert.strictEqual(Object.keys(capturedRpcPayload).length, 29, 'Must pass exact 29 RPC arguments');
    assert.strictEqual('p_tenant_id' in capturedRpcPayload, false);
    assert.strictEqual('p_client_identifier' in capturedRpcPayload, false);
    assert.strictEqual('p_honeypot' in capturedRpcPayload, true);

    // RPC failure must NEVER fall back to direct POST /rest/v1/crm_intake_applications
    let directInsertAttempted = false;
    adminHandler.setTestHttpsInterceptor((url, opts) => {
      if (url.includes('/rest/v1/crm_intake_applications') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/rest/v1/crm_intake_applications') && opts.method === 'POST') {
        directInsertAttempted = true;
        return { status: 201, body: [] };
      }
      if (url.includes('/rest/v1/rpc/submit_applicant_intake')) return { status: 500, body: { message: 'RPC failure' } };
      return { status: 200, body: [] };
    });

    const rRpcFail = createMockReqRes({
      url: '/api/intake/google-forms',
      headers: { 'x-clasptek-webhook-secret': 'wh_secret_h10c_test' },
      body: { responseId: 'gf_resp_2', firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com' }
    });
    await adminHandler(rRpcFail.req, rRpcFail.res);
    assert.strictEqual(rRpcFail.res.statusCode, 400);
    assert.strictEqual(directInsertAttempted, false, 'Must NEVER fall back to direct crm_intake_applications insert');

    // Duplicate replay -> 200 with isDuplicate: true
    adminHandler.setTestHttpsInterceptor((url, opts) => {
      if (url.includes('/rest/v1/crm_intake_applications') && opts.method === 'GET') {
        return { status: 200, body: [{ id: 'app_1', application_number: 'APP-2026-000101', status: 'NEW' }] };
      }
      throw new Error(`Unexpected ${url}`);
    });
    const rDup = createMockReqRes({
      url: '/api/intake/google-forms',
      headers: { 'x-clasptek-webhook-secret': 'wh_secret_h10c_test' },
      body: { responseId: 'gf_resp_1', firstName: 'Ada', lastName: 'Lovelace' }
    });
    await adminHandler(rDup.req, rDup.res);
    assert.strictEqual(rDup.res.statusCode, 200);
    assert.strictEqual(rDup.res.getJson().isDuplicate, true);

    adminHandler.setTestHttpsInterceptor(null);
  });

  // ============================================================================
  // 6. FINANCE AUDIT D1 COMPATIBILITY & ESS RETURNING FIX VERIFICATION
  // ============================================================================
  await runTest('AUDIT', '18_EssAndCertAuditInsertsAvoidIncompatibleReturningSelect', () => {
    const essRouteSrc = fs.readFileSync(path.join(REPO_ROOT, 'app', 'api', 'ess', 'security', 'route.ts'), 'utf8');
    const essQuerySrc = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'ess', 'queries.ts'), 'utf8');
    const certQuerySrc = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'certificates', 'certificate-queries.ts'), 'utf8');
    const adminSrc = fs.readFileSync(path.join(REPO_ROOT, 'api', 'admin.js'), 'utf8');

    assert.strictEqual(/finance_audit_log[\s\S]{0,600}\.select\(\)/.test(essRouteSrc), false);
    assert.strictEqual(/finance_audit_log[\s\S]{0,600}\.select\(\)/.test(essQuerySrc), false);
    assert.strictEqual(/serviceClient\.from\('finance_audit_log'\)\.insert\(auditData\)\.select/.test(certQuerySrc), false);
    assert.strictEqual(adminSrc.includes("d3b07384-d113-494a-a1b6-7b003a27011d"), false, 'Hardcoded tenant UUID must be removed');
    assert.strictEqual(adminSrc.includes("/rest/v1/tenants?"), false, 'Direct tenants?limit=1 query must be removed');
  });

  console.log(`H10C_APP_REGRESSION_SUMMARY|PASSED=${passed}|FAILED=${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('UNHANDLED_TEST_ERROR:', err);
  process.exit(1);
});
