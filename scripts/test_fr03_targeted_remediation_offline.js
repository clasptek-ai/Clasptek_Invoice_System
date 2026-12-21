/**
 * scripts/test_fr03_targeted_remediation_offline.js
 * Focused offline regression suite for FR-03A (A1 resend-invite, A2 programme creation,
 * A3 legacy personnel provisioning canonical columns, A4 auth boundary invariants).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const Module = require('module');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
process.env.NODE_ENV = 'test';
process.env.CLASPTEK_TEST_MODE = 'true';
process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';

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

function loadTsModule(relPath, mocks = {}) {
  const absPath = path.join(ROOT, relPath);
  const src = fs.readFileSync(absPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const mod = new Module(absPath, module);
  mod.filename = absPath;
  mod.paths = Module._nodeModulePaths(path.dirname(absPath));
  const origRequire = mod.require.bind(mod);
  mod.require = function patchedRequire(spec) {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
    if (spec.startsWith('@/')) {
      const target = path.join(ROOT, spec.slice(2));
      const tsPath = target.endsWith('.ts') ? target : `${target}.ts`;
      if (fs.existsSync(tsPath)) return loadTsModule(path.relative(ROOT, tsPath), mocks);
    }
    return origRequire(spec);
  };
  mod._compile(transpiled, absPath);
  return mod.exports;
}

function makeNextServerMock() {
  class NextResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status || 200;
    }
    static json(body, init = {}) {
      return new NextResponse(body, init);
    }
    async json() {
      return this.body;
    }
  }
  return { NextResponse, NextRequest: class NextRequest {} };
}

function makeRequest(url, body = {}) {
  return { url, json: async () => body, headers: new Map() };
}

function chainable(resolveFn) {
  const ops = [];
  const obj = {
    select: (cols) => { ops.push(['select', cols]); return obj; },
    eq: (k, v) => { ops.push(['eq', k, v]); return obj; },
    gte: (k, v) => { ops.push(['gte', k, v]); return obj; },
    limit: (n) => { ops.push(['limit', n]); return Promise.resolve(resolveFn(ops)); },
    maybeSingle: () => Promise.resolve(resolveFn(ops)),
    single: () => Promise.resolve(resolveFn(ops)),
    order: () => obj,
  };
  return obj;
}

async function main() {
  console.log('\n=== FR-03A Targeted Remediation Offline Regression Suite ===\n');

  const nextServerMock = makeNextServerMock();
  const typesAuth = loadTsModule('types/auth.ts');
  const progValidation = loadTsModule('lib/academics/programme-validation.ts');

  const queriesMod = loadTsModule('lib/admin/personnel-queries.ts', {
    '@/lib/supabase/server': {
      createServerClient: async () => { throw new Error('unmocked createServerClient'); },
      createSupabaseServiceClient: () => { throw new Error('unmocked createSupabaseServiceClient'); },
    },
    '@/lib/finance/queries': { recordFinanceAuditLog: async () => {} },
    '@/types/auth': typesAuth,
  });

  // ---------------------------------------------------------------------------
  // A1: Resend-Invite & Retired provision-invite
  // ---------------------------------------------------------------------------
  console.log('[A1] Genuine provider-backed invitation dispatch:');

  await test('A1.1 Rejects missing, active, suspended, inactive personnel, and confirmed auth identities with zero provider calls', async () => {
    const setupAndCall = async ({ mem, pers, authUser }) => {
      queriesMod.resetInvitationRateLimitForTests();
      let inviteCalls = 0;
      queriesMod.setPersonnelQueriesDepsForTests({
        createServerClient: async () => ({
          from: (table) => {
            if (table === 'tenant_memberships') return chainable(() => ({ data: mem, error: null }));
            if (table === 'personnel') return chainable(() => ({ data: pers, error: null }));
            if (table === 'finance_audit_log') return chainable(() => ({ data: [], error: null }));
            throw new Error(`Unexpected table: ${table}`);
          },
        }),
        createSupabaseServiceClient: () => ({
          auth: {
            admin: {
              getUserById: async () => ({ data: { user: authUser }, error: null }),
              inviteUserByEmail: async () => { inviteCalls++; return { data: {}, error: null }; },
            },
          },
        }),
      });
      const res = await queriesMod.resendUserInvitation('tenant-1', { id: 'admin-1', role: 'Super Admin' }, 'u-1');
      assert.strictEqual(inviteCalls, 0, 'Must never dispatch when ineligible');
      return res;
    };

    const missing = await setupAndCall({ mem: null, pers: null, authUser: { email: 'a@b.org' } });
    assert.strictEqual(missing.status, 404);

    const active = await setupAndCall({ mem: { status: 'active', role: 'STAFF' }, pers: null, authUser: { email: 'a@b.org' } });
    assert.strictEqual(active.status, 409);
    assert(active.error.toLowerCase().includes('password reset'));

    const suspended = await setupAndCall({ mem: { status: 'suspended', role: 'STAFF' }, pers: null, authUser: { email: 'a@b.org' } });
    assert.strictEqual(suspended.status, 409);

    const inactivePers = await setupAndCall({ mem: { status: 'invited', role: 'STAFF' }, pers: { employment_status: 'terminated' }, authUser: { email: 'a@b.org' } });
    assert.strictEqual(inactivePers.status, 409);
    assert.strictEqual(inactivePers.code, 'PERSONNEL_INACTIVE');

    const confirmed = await setupAndCall({
      mem: { status: 'invited', role: 'STAFF' },
      pers: { employment_status: 'active' },
      authUser: { email: 'a@b.org', email_confirmed_at: '2026-01-01T00:00:00Z' },
    });
    assert.strictEqual(confirmed.status, 409);
    assert.strictEqual(confirmed.code, 'IDENTITY_ALREADY_CONFIRMED');
  });

  await test('A1.2 Enforces authoritative email, audits accepted dispatch, never leaks inviteToken, and handles provider rejection', async () => {
    queriesMod.resetInvitationRateLimitForTests();
    const invitedEmails = [];
    const audits = [];
    let providerResult = { error: null };

    queriesMod.setPersonnelQueriesDepsForTests({
      createServerClient: async () => ({
        from: (table) => {
          if (table === 'tenant_memberships') return chainable(() => ({ data: { status: 'invited', role: 'FACILITATOR' }, error: null }));
          if (table === 'personnel') return chainable(() => ({ data: { employment_status: 'active', email: 'wrong.hr@example.com' }, error: null }));
          throw new Error(`Unexpected table: ${table}`);
        },
        rpc: async (fn, params) => {
          if (fn === 'reserve_invitation_dispatch') {
            return { data: { ok: true, http_status: 200, reservation_id: `res_${params.p_target_user_id}` }, error: null };
          }
          throw new Error(`Caller client must NOT invoke ${fn}`);
        },
      }),
      createSupabaseServiceClient: () => ({
        auth: {
          admin: {
            getUserById: async () => ({ data: { user: { email: 'Auth.Official@clasptek.org', email_confirmed_at: null } }, error: null }),
            inviteUserByEmail: async (email, opts) => {
              invitedEmails.push({ email, opts });
              return providerResult;
            },
          },
        },
        rpc: async (fn, params) => {
          if (fn === 'finalize_invitation_dispatch') {
            assert.strictEqual(params.p_actor_id, 'admin-1', 'Server-only finalize must bind verified actor_id');
            const action =
              params.p_outcome === 'ACCEPTED'
                ? 'INVITATION_RESENT'
                : params.p_outcome === 'UNCERTAIN'
                  ? 'INVITATION_DISPATCH_UNCERTAIN'
                  : 'INVITATION_DISPATCH_FAILED';
            audits.push({ action, outcome: params.p_outcome, reservation_id: params.p_reservation_id });
            return { data: { ok: true, reservation_id: params.p_reservation_id, status: params.p_outcome, audit_log_id: 'aud_1' }, error: null };
          }
          throw new Error(`Unexpected service rpc: ${fn}`);
        },
      }),
    });

    const ok = await queriesMod.resendUserInvitation('tenant-1', { id: 'admin-1', role: 'Super Admin' }, 'u-inv-1');
    assert.strictEqual(ok.success, true);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.invitationDispatched, true);
    assert.strictEqual(ok.inviteToken, undefined);
    assert.strictEqual(ok.email, 'auth.official@clasptek.org');
    assert.strictEqual(invitedEmails.length, 1);
    assert.strictEqual(invitedEmails[0].email, 'auth.official@clasptek.org');
    assert(invitedEmails[0].opts.redirectTo.endsWith('/reset-password'));
    assert.strictEqual(audits[0].action, 'INVITATION_RESENT');

    // Provider error -> 502 + INVITATION_DISPATCH_FAILED audit
    providerResult = { error: { message: 'SMTP unavailable', status: 503 } };
    const fail = await queriesMod.resendUserInvitation('tenant-1', { id: 'admin-1', role: 'Super Admin' }, 'u-inv-2');
    assert.strictEqual(fail.success, false);
    assert.strictEqual(fail.status, 502);
    assert.strictEqual(fail.invitationDispatched, false);
    assert.strictEqual(audits[1].action, 'INVITATION_DISPATCH_FAILED');

    // Provider rate limit -> 429
    providerResult = { error: { message: 'Email rate limit exceeded', status: 429 } };
    const rl = await queriesMod.resendUserInvitation('tenant-1', { id: 'admin-1', role: 'Super Admin' }, 'u-inv-3');
    assert.strictEqual(rl.success, false);
    assert.strictEqual(rl.status, 429);
    assert.strictEqual(rl.code, 'PROVIDER_RATE_LIMITED');
  });

  await test('A1.3 Enforces DB-backed per-target cooldown (429) and PATCH provision-invite returns 410 retired', async () => {
    queriesMod.resetInvitationRateLimitForTests();
    let inviteCalls = 0;
    queriesMod.setPersonnelQueriesDepsForTests({
      createServerClient: async () => ({
        from: (table) => {
          if (table === 'tenant_memberships') return chainable(() => ({ data: { status: 'invited', role: 'STAFF' }, error: null }));
          if (table === 'personnel') return chainable(() => ({ data: { employment_status: 'active' }, error: null }));
          throw new Error(`Unexpected table: ${table}`);
        },
        rpc: async (fn) => {
          if (fn === 'reserve_invitation_dispatch') {
            return {
              data: {
                ok: false,
                http_status: 429,
                code: 'INVITATION_COOLDOWN',
                retry_after_seconds: 60,
                error: 'An invitation was sent to this user recently. Please wait before resending.',
              },
              error: null,
            };
          }
          throw new Error(`Unexpected rpc: ${fn}`);
        },
      }),
      createSupabaseServiceClient: () => ({
        auth: {
          admin: {
            getUserById: async () => ({ data: { user: { email: 'recent@clasptek.org' } }, error: null }),
            inviteUserByEmail: async () => { inviteCalls++; return { error: null }; },
          },
        },
      }),
    });

    const cooled = await queriesMod.resendUserInvitation('tenant-1', { id: 'admin-1', role: 'Super Admin' }, 'u-inv-cool');
    assert.strictEqual(cooled.status, 429);
    assert.strictEqual(cooled.code, 'INVITATION_COOLDOWN');
    assert.strictEqual(inviteCalls, 0);

    const usersRoute = loadTsModule('app/api/admin/users/route.ts', {
      'next/server': nextServerMock,
      '@/lib/auth/server': {
        requireAuth: async () => ({ session: { user: { id: 'admin-1' }, role: 'Super Admin', tenantId: 'tenant-1' }, errorResponse: null }),
      },
      '../../../../lib/admin/personnel-queries': queriesMod,
      '@/lib/supabase/server': { createServerClient: async () => ({}) },
      '@/types/auth': typesAuth,
    });
    const retired = await usersRoute.PATCH(makeRequest('http://localhost/api/admin/users', { action: 'provision-invite', personnelId: 'pers-1' }));
    const retiredBody = await retired.json();
    assert.strictEqual(retired.status, 410);
    assert.strictEqual(retiredBody.success, false);
    assert.strictEqual(retiredBody.code, 'INVITE_PROVISIONING_RETIRED');
    assert.strictEqual(retiredBody.inviteToken, undefined);
  });

  // ---------------------------------------------------------------------------
  // A2: Programme Creation Workflow
  // ---------------------------------------------------------------------------
  console.log('\n[A2] Programme creation validation, RBAC, uniqueness & audit:');

  await test('A2.1 validateProgrammeInput enforces canonical 14.0.0 constraints and zero-exam model', () => {
    const valid = progValidation.validateProgrammeInput({
      code: 'clp-ai',
      name: 'Applied AI Engineering',
      duration_weeks: 12,
      session_count: 24,
      tuition_fee: 350000,
      max_discount_pct: 10,
      allow_installments: true,
      installment_first_pct: 60,
      installment_second_pct: 40,
      status: 'active',
      category: 'Tech Training',
    });
    assert.strictEqual(valid.ok, true);
    assert.strictEqual(valid.value.code, 'CLP-AI');

    const bad = progValidation.validateProgrammeInput({
      code: '!',
      name: 'X',
      duration_weeks: 0,
      session_count: -1,
      tuition_fee: -500,
      max_discount_pct: 120,
      allow_installments: true,
      installment_first_pct: 50,
      installment_second_pct: 40,
      status: 'archived',
    });
    assert.strictEqual(bad.ok, false);
    for (const k of ['code', 'name', 'duration_weeks', 'session_count', 'tuition_fee', 'max_discount_pct', 'installment_second_pct', 'status']) {
      assert(bad.errors[k], `Expected error for ${k}`);
    }
  });

  await test('A2.2 POST /api/admissions/programmes enforces Super Admin RBAC, duplicate 409, and atomic RPC creation + rollback on audit failure', async () => {
    let session = null;
    let existingCodes = new Set();
    let insertedRows = [];
    let auditRows = [];
    let auditErr = null;

    const route = loadTsModule('app/api/admissions/programmes/route.ts', {
      'next/server': nextServerMock,
      '@/lib/auth/server': { getAuthoritativeSession: async () => session },
      '@/lib/admissions/queries': { getProgrammes: async () => [] },
      '@/lib/academics/programme-validation': progValidation,
      '@/lib/supabase/server': {
        createServerClient: async () => ({
          rpc: async (fn, params) => {
            assert.strictEqual(fn, 'create_programme_with_audit');
            if (existingCodes.has(`${params.p_tenant_id}:${params.p_code}`)) {
              return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_programmes_tenant_code"' } };
            }
            if (auditErr) {
              // Atomic transaction rollback: neither audit nor programme row persists
              return { data: null, error: auditErr };
            }
            const row = {
              id: params.p_programme_id,
              tenant_id: params.p_tenant_id,
              code: params.p_code,
              name: params.p_name,
              status: params.p_status,
            };
            existingCodes.add(`${params.p_tenant_id}:${params.p_code}`);
            insertedRows.push(row);
            auditRows.push({
              id: params.p_audit_id,
              tenant_id: params.p_tenant_id,
              action: 'PROGRAMME_CREATED',
              entity_id: params.p_programme_id,
              actor_id: session.user.id,
            });
            return { data: row, error: null };
          },
        }),
      },
    });

    const validBody = {
      code: 'CLP-SEC',
      name: 'Cloud Security Bootcamp',
      duration_weeks: 10,
      session_count: 20,
      tuition_fee: 400000,
      max_discount_pct: 5,
      allow_installments: true,
      installment_first_pct: 60,
      installment_second_pct: 40,
      status: 'active',
    };

    const unauth = await route.POST(makeRequest('http://localhost/api/admissions/programmes', validBody));
    assert.strictEqual(unauth.status, 401);

    for (const deniedRole of ['Finance Manager', 'Finance Staff', 'Staff', 'Facilitator', 'Student']) {
      session = { user: { id: 'u-1' }, role: deniedRole, tenantId: 'tenant-1' };
      const r = await route.POST(makeRequest('http://localhost/api/admissions/programmes', validBody));
      assert.strictEqual(r.status, 403, `Role ${deniedRole} must be denied`);
    }

    session = { user: { id: 'admin-1' }, role: 'Super Admin', tenantId: 'tenant-1' };
    existingCodes.add('tenant-1:CLP-SEC');
    const dup = await route.POST(makeRequest('http://localhost/api/admissions/programmes', validBody));
    assert.strictEqual(dup.status, 409);

    existingCodes.clear();
    const created = await route.POST(makeRequest('http://localhost/api/admissions/programmes', validBody));
    const createdBody = await created.json();
    assert.strictEqual(created.status, 201);
    assert.strictEqual(createdBody.ok, true);
    assert.strictEqual(insertedRows[0].tenant_id, 'tenant-1');
    assert.strictEqual(insertedRows[0].code, 'CLP-SEC');
    assert.strictEqual(auditRows[0].action, 'PROGRAMME_CREATED');
    assert.strictEqual(auditRows[0].actor_id, 'admin-1');

    const countBeforeAuditFail = insertedRows.length;
    auditErr = { code: 'P0001', message: 'audit write denied' };
    const audFail = await route.POST(makeRequest('http://localhost/api/admissions/programmes', { ...validBody, code: 'CLP-SEC2' }));
    const audFailBody = await audFail.json();
    assert.strictEqual(audFail.status, 500);
    assert.strictEqual(audFailBody.code, 'DATABASE_ERROR');
    assert.strictEqual(audFailBody.programmeCreated, undefined);
    assert.strictEqual(insertedRows.length, countBeforeAuditFail, 'Atomic rollback must leave zero persisted programme on audit failure');
  });

  // ---------------------------------------------------------------------------
  // A3: Legacy personnel provisioning canonical 14.0.0 schema
  // ---------------------------------------------------------------------------
  console.log('\n[A3] Legacy api/admin.js canonical personnel columns:');

  await test('A3.1 handleProvisionUser writes canonical personnel columns (no designation/monthly_salary/hourly_rate/status)', async () => {
    const prevEnv = {
      SUPABASE_URL: process.env.SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    };
    process.env.SUPABASE_URL = 'https://dwhjoiebzwnjdpcvcwvs.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'fr03_dummy_service_role_key';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'fr03_dummy_anon_key';

    const adminHandler = require('../api/admin.js');
    let capturedPersonnelPayload = null;
    const TENANT_UUID = '11111111-1111-4111-8111-111111111111';
    try {
      adminHandler.setTestHttpsInterceptor((url, opts, payload) => {
        if (url.includes('/auth/v1/user')) return { status: 200, body: { id: 'admin-1' } };
        if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'GET') {
          return { status: 200, body: [{ tenant_id: TENANT_UUID, role: 'SUPER_ADMIN', status: 'active' }] };
        }
        if (url.includes('/rest/v1/profiles') && opts.method === 'GET') return { status: 200, body: [] };
        if (url.includes('/auth/v1/admin/users') && opts.method === 'GET') return { status: 200, body: { users: [] } };
        if (url.includes('/rest/v1/personnel') && opts.method === 'GET') return { status: 200, body: [] };
        if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'POST') return { status: 201, body: [payload] };
        if (url.includes('/rest/v1/idempotency_keys')) return { status: 200, body: [] };
        if (url.includes('/auth/v1/admin/users') && opts.method === 'POST') return { status: 200, body: { id: 'new-u-1', email: 'fac@clasptek.org' } };
        if (url.includes('/rest/v1/profiles') && opts.method === 'POST') return { status: 201, body: '' };
        if (url.includes('/rest/v1/personnel') && opts.method === 'POST') {
          capturedPersonnelPayload = payload;
          return { status: 201, body: [{ id: payload.id, employee_id: payload.employee_id }] };
        }
        if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'POST') return { status: 201, body: '' };
        if (url.includes('/rest/v1/rpc/activate_provisioned_user_with_audit') && opts.method === 'POST') {
          return { status: 200, body: { ok: true, status: 'active' } };
        }
        if (url.includes('/rest/v1/finance_audit_log') && opts.method === 'POST') return { status: 201, body: '' };
        return { status: 200, body: [] };
      });

      const res = {
        statusCode: 200,
        headers: {},
        setHeader(k, v) { this.headers[k] = v; },
        end(data) { this.raw = data; },
        getJson() { return JSON.parse(this.raw || '{}'); },
      };
      const req = {
        method: 'POST',
        url: '/api/admin/provision-user',
        headers: { authorization: 'Bearer hdr.payload.sig', 'content-type': 'application/json', 'x-idempotency-key': 'fr03-a3-1-canonical-key' },
        body: {
          email: 'fac@clasptek.org',
          password: 'StrongPassword123!',
          fullName: 'Grace Hopper',
          role: 'FACILITATOR',
          employeeType: 'facilitator',
          designation: 'Lead Cybersecurity Facilitator',
          monthlySalary: 50000,
          hourlyRate: 25000,
        },
      };
      await adminHandler(req, res);
      assert.strictEqual(res.statusCode, 201, `Expected 201, got ${res.statusCode}: ${res.raw}`);
      assert(capturedPersonnelPayload, 'Must insert personnel row');
      assert.strictEqual(capturedPersonnelPayload.job_title, 'Lead Cybersecurity Facilitator');
      assert.strictEqual(capturedPersonnelPayload.employment_status, 'active');
      assert.strictEqual(capturedPersonnelPayload.compensation_type, 'per_session');
      assert.strictEqual(capturedPersonnelPayload.basic_pay, 50000);
      assert.strictEqual(capturedPersonnelPayload.facilitator_rate, 25000);
      for (const obsolete of ['designation', 'monthly_salary', 'hourly_rate', 'status']) {
        assert.strictEqual(Object.prototype.hasOwnProperty.call(capturedPersonnelPayload, obsolete), false, `Must not write obsolete column ${obsolete}`);
      }
    } finally {
      adminHandler.setTestHttpsInterceptor(null);
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  // ---------------------------------------------------------------------------
  // A4: Authentication deployment boundary
  // ---------------------------------------------------------------------------
  console.log('\n[A4] Runtime mock-token removal remains intact:');

  await test('A4.1 api/_lib/google-oauth-config.js has zero runtime mock-token shortcuts', () => {
    const src = fs.readFileSync(path.join(ROOT, 'api/_lib/google-oauth-config.js'), 'utf8');
    const authFnStart = src.indexOf('async function authenticateCaller(');
    const authFn = src.slice(authFnStart, src.indexOf('\n/**\n * Server-side Return URL', authFnStart));
    for (const forbidden of ['test_valid_jwt', 'sim_test_token', 'req.__testUser', 'req.__testUnauthenticated', "startsWith('mock_')"]) {
      assert(!authFn.includes(forbidden), `authenticateCaller must not contain ${forbidden}`);
    }
  });

  console.log(`\nFR03_SUMMARY|PASSED=${passed}|FAILED=${failed}\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
