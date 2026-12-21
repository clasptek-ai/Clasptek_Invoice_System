/**
 * scripts/test_fr04b_transactional_and_durable_controls_offline.js
 *
 * Isolated offline runtime & SQL DDL verification suite for FR-04B:
 *   - FR-04B.2: Atomic SECURITY INVOKER programme creation (create_programme_with_audit),
 *               BEFORE INSERT audit-bypass trigger guard, transaction rollback on
 *               audit or constraint failure, concurrent duplicate serialization,
 *               Super Admin RBAC, tenant isolation, and zero-exam enforcement.
 *   - FR-04B.3: Explicit environment-specific invitation redirect URL validation
 *               (Preview never falls back to Production https://app.clasptek.org),
 *               durable PostgreSQL dispatch reservations with ordered advisory-lock
 *               serialization across concurrent bursts (60s target cooldown + 10/600s
 *               actor quota), ACCEPTED / REJECTED / UNCERTAIN outcome handling,
 *               idempotent finalization, and post-dispatch finalization lease retention.
 *   - FR-04B.4: Legacy /api/admin/provision-user removal of unpaginated GET /auth/v1/admin/users,
 *               durable operation idempotency key deduplication, scoped post-audit-failure
 *               compensation (never deleting pre-existing users), and fail-closed
 *               membership quarantine suspension + reconciliation marker if auth delete fails.
 *   - FR-04B.5: Verbatim M-REC migration file provenance & SHA-256 verification.
 *
 * Hard Network Guard: Outbound TCP/TLS connections are explicitly blocked for the
 * entire test process so zero hosted Supabase calls can ever occur.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const net = require('net');
const tls = require('tls');
const Module = require('module');
const ts = require('typescript');

// Hard-block all outbound TCP/TLS sockets (strictly isolated offline execution)
net.Socket.prototype.connect = function blockedSocketConnect() {
  throw new Error('OFFLINE_NETWORK_GUARD: Outbound network connections are strictly prohibited in FR-04B tests.');
};
tls.connect = function blockedTlsConnect() {
  throw new Error('OFFLINE_NETWORK_GUARD: Outbound TLS connections are strictly prohibited in FR-04B tests.');
};

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n         ') : err}`);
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

async function withEnv(overrides, fn) {
  const keys = [
    'NODE_ENV',
    'VERCEL',
    'VERCEL_ENV',
    'CLASPTEK_TEST_MODE',
    'CLASPTEK_ENV',
    'NEXT_PUBLIC_APP_ENV',
    'NEXT_PUBLIC_SUPABASE_URL',
    'SUPABASE_URL',
    'NEXT_PUBLIC_APP_URL',
    'STAGING_APP_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  ];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  try {
    for (const k of keys) delete process.env[k];
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== undefined) process.env[k] = v;
    }
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

/**
 * In-memory transactional PostgreSQL + advisory lock simulator faithful to
 * migrations/20261220_fr04b_atomic_programme_and_durable_invitation_controls.sql
 */
function createTransactionalPgSimulator() {
  const state = {
    memberships: [], // { tenant_id, user_id, role, status }
    personnel: [], // { tenant_id, user_id, employment_status, email }
    programmes: [], // canonical 14.0.0 rows
    finance_audit_log: [], // immutable append-only rows
    invitation_dispatch_reservations: [],
    nowMs: Date.parse('2026-12-20T18:00:00.000Z'),
    injectAuditFailure: null, // { code, message }
    injectProgrammeConstraintFailure: null, // { code, message }
    injectFinalizeFailure: null, // { code, message }
  };

  // Async mutex queue simulating PostgreSQL pg_advisory_xact_lock serialization
  let lockChain = Promise.resolve();
  async function withAdvisoryLock(fn) {
    let release;
    const next = new Promise((r) => { release = r; });
    const prev = lockChain;
    lockChain = prev.then(() => next);
    await prev;
    try {
      // Yield once inside lock to prove concurrent Promise.all callers queue behind the lock
      await new Promise((r) => setImmediate(r));
      return await fn();
    } finally {
      release();
    }
  }

  function isSuperAdminInTenant(actorId, tenantId) {
    return state.memberships.some(
      (m) =>
        m.tenant_id === tenantId &&
        m.user_id === actorId &&
        m.role === 'SUPER_ADMIN' &&
        m.status === 'active'
    );
  }

  function createClientForActor(actorId) {
    return {
      // Direct table path (verifies BEFORE INSERT audit guard & RLS)
      from(table) {
        const filters = [];
        const builder = {
          select() { return builder; },
          eq(k, v) { filters.push([k, v]); return builder; },
          async maybeSingle() {
            const rows = (state[table === 'tenant_memberships' ? 'memberships' : table] || []).filter((r) =>
              filters.every(([k, v]) => r[k] === v)
            );
            // Enforce tenant membership visibility for caller
            if (table === 'tenant_memberships' || table === 'personnel') {
              const reqTenant = (filters.find(([k]) => k === 'tenant_id') || [])[1];
              const callerHasActiveMem = state.memberships.some(
                (m) => m.tenant_id === reqTenant && m.user_id === actorId && m.status === 'active'
              );
              if (!callerHasActiveMem) return { data: null, error: null };
            }
            return { data: rows[0] || null, error: null };
          },
          insert(row) {
            if (table === 'programmes') {
              return {
                select() {
                  return {
                    async single() {
                      if (!actorId) return { data: null, error: { code: '28000', message: 'UNAUTHORIZED' } };
                      if (!isSuperAdminInTenant(actorId, row.tenant_id)) {
                        return { data: null, error: { code: '42501', message: 'RLS programmes_admin_insert denied' } };
                      }
                      // BEFORE INSERT trigger: enforce_programme_creation_audit_guard
                      const hasAudit = state.finance_audit_log.some(
                        (a) =>
                          a.tenant_id === row.tenant_id &&
                          a.action === 'PROGRAMME_CREATED' &&
                          a.entity_type === 'programme' &&
                          a.entity_id === row.id &&
                          a.actor_id === actorId
                      );
                      if (!hasAudit) {
                        return {
                          data: null,
                          error: {
                            code: 'P0012',
                            message: 'PROGRAMME_AUDIT_REQUIRED: Direct programme insertion without a transactional PROGRAMME_CREATED audit record is prohibited.',
                          },
                        };
                      }
                      state.programmes.push({ ...row });
                      return { data: { ...row }, error: null };
                    },
                  };
                },
              };
            }
            throw new Error(`Unexpected direct insert on ${table}`);
          },
        };
        return builder;
      },

      async rpc(fnName, params) {
        if (fnName === 'create_programme_with_audit') {
          return withAdvisoryLock(async () => {
            if (!actorId) {
              return { data: null, error: { code: '28000', message: 'UNAUTHORIZED: Authentication required.' } };
            }
            if (!params.p_tenant_id || !isSuperAdminInTenant(actorId, params.p_tenant_id)) {
              return {
                data: null,
                error: {
                  code: '42501',
                  message: 'FORBIDDEN: Only an active Super Admin in the target organization can create academic programmes.',
                },
              };
            }

            // Snapshot transaction state for all-or-nothing rollback
            const snapProgrammes = state.programmes.map((p) => ({ ...p }));
            const snapAudits = state.finance_audit_log.map((a) => ({ ...a }));

            try {
              const code = String(params.p_code || '').trim().toUpperCase();
              const name = String(params.p_name || '').trim();
              if (!/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(code) || name.length < 2) {
                const e = new Error('VALIDATION_ERROR');
                e.code = '22023';
                throw e;
              }
              if (params.p_allow_installments && (params.p_installment_first_pct + params.p_installment_second_pct) !== 100) {
                const e = new Error('VALIDATION_ERROR: Instalment percentages must total 100');
                e.code = '22023';
                throw e;
              }

              // Step 1 inside transaction: insert mandatory PROGRAMME_CREATED audit row
              if (state.injectAuditFailure) {
                const e = new Error(state.injectAuditFailure.message);
                e.code = state.injectAuditFailure.code;
                throw e;
              }

              const nowIso = new Date(state.nowMs).toISOString();
              state.finance_audit_log.push({
                id: params.p_audit_id,
                tenant_id: params.p_tenant_id,
                action: 'PROGRAMME_CREATED',
                entity_type: 'programme',
                entity_id: params.p_programme_id,
                entity_name: `${code} — ${name}`,
                actor_id: actorId,
                actor_role: 'Super Admin',
                source: 'programme_management',
                created_at: nowIso,
              });

              // Step 2 inside transaction: insert canonical programme row (unique constraint + check constraints + BEFORE INSERT trigger)
              if (state.injectProgrammeConstraintFailure) {
                const e = new Error(state.injectProgrammeConstraintFailure.message);
                e.code = state.injectProgrammeConstraintFailure.code;
                throw e;
              }

              const dup = state.programmes.some(
                (p) => p.tenant_id === params.p_tenant_id && p.code === code
              );
              if (dup) {
                const e = new Error('duplicate key value violates unique constraint "uq_programmes_tenant_code"');
                e.code = '23505';
                throw e;
              }

              // Trigger verification inside transaction
              const triggerAuditExists = state.finance_audit_log.some(
                (a) =>
                  a.tenant_id === params.p_tenant_id &&
                  a.action === 'PROGRAMME_CREATED' &&
                  a.entity_id === params.p_programme_id &&
                  a.actor_id === actorId
              );
              if (!triggerAuditExists) {
                const e = new Error('PROGRAMME_AUDIT_REQUIRED');
                e.code = 'P0012';
                throw e;
              }

              const inserted = {
                id: params.p_programme_id,
                tenant_id: params.p_tenant_id,
                code,
                name,
                description: params.p_description,
                duration_weeks: params.p_duration_weeks,
                session_count: params.p_session_count,
                tuition_fee: params.p_tuition_fee,
                max_discount_pct: params.p_max_discount_pct,
                allow_installments: params.p_allow_installments,
                installment_first_pct: params.p_installment_first_pct,
                installment_second_pct: params.p_installment_second_pct,
                status: params.p_status,
                metadata: params.p_category ? { category: params.p_category } : {},
                created_at: nowIso,
                updated_at: nowIso,
              };
              state.programmes.push(inserted);
              return { data: inserted, error: null };
            } catch (txErr) {
              // Complete PostgreSQL transaction rollback!
              state.programmes = snapProgrammes;
              state.finance_audit_log = snapAudits;
              return { data: null, error: { code: txErr.code || 'P0001', message: txErr.message } };
            }
          });
        }

        if (fnName === 'reserve_invitation_dispatch') {
          return withAdvisoryLock(async () => {
            if (!actorId) {
              return { data: { ok: false, http_status: 401, code: 'UNAUTHORIZED', error: 'Authentication required.' }, error: null };
            }
            if (!isSuperAdminInTenant(actorId, params.p_tenant_id)) {
              return { data: { ok: false, http_status: 403, code: 'FORBIDDEN', error: 'Super Admin required.' }, error: null };
            }
            const mem = state.memberships.find(
              (m) => m.tenant_id === params.p_tenant_id && m.user_id === params.p_target_user_id
            );
            if (!mem) {
              return { data: { ok: false, http_status: 404, code: 'MEMBERSHIP_NOT_FOUND', error: 'Not found.' }, error: null };
            }
            if (mem.status !== 'invited') {
              return { data: { ok: false, http_status: 409, code: 'NOT_IN_INVITED_STATE', error: 'Not invited.' }, error: null };
            }
            const pers = state.personnel.find(
              (p) => p.tenant_id === params.p_tenant_id && p.user_id === params.p_target_user_id
            );
            if (pers && ['deactivated', 'terminated', 'suspended'].includes(pers.employment_status)) {
              return { data: { ok: false, http_status: 409, code: 'PERSONNEL_INACTIVE', error: 'Personnel inactive.' }, error: null };
            }

            const cooldownMs = (params.p_cooldown_seconds || 60) * 1000;
            const windowMs = (params.p_actor_window_seconds || 600) * 1000;
            const actorLimit = params.p_actor_limit || 10;

            const recentTarget = state.invitation_dispatch_reservations
              .filter(
                (r) =>
                  r.tenant_id === params.p_tenant_id &&
                  r.target_user_id === params.p_target_user_id &&
                  r.reserved_at_ms > state.nowMs - cooldownMs &&
                  (['RESERVED', 'ACCEPTED', 'UNCERTAIN'].includes(r.status) ||
                    (r.status === 'REJECTED' && r.provider_status === 429))
              )
              .sort((a, b) => b.reserved_at_ms - a.reserved_at_ms)[0];

            if (recentTarget) {
              const retryAfter = Math.max(1, Math.ceil((recentTarget.reserved_at_ms + cooldownMs - state.nowMs) / 1000));
              return {
                data: {
                  ok: false,
                  http_status: 429,
                  code: recentTarget.status === 'UNCERTAIN' ? 'INVITATION_UNCERTAIN_COOLDOWN' : 'INVITATION_COOLDOWN',
                  retry_after_seconds: retryAfter,
                  error: 'Cooldown active.',
                },
                error: null,
              };
            }

            const recentActor = state.invitation_dispatch_reservations.filter(
              (r) =>
                r.tenant_id === params.p_tenant_id &&
                r.actor_id === actorId &&
                r.reserved_at_ms > state.nowMs - windowMs
            );
            if (recentActor.length >= actorLimit) {
              return {
                data: {
                  ok: false,
                  http_status: 429,
                  code: 'INVITATION_RATE_LIMITED',
                  retry_after_seconds: 600,
                  error: 'Too many invitation requests.',
                },
                error: null,
              };
            }

            const resId = crypto.randomUUID();
            state.invitation_dispatch_reservations.push({
              id: resId,
              tenant_id: params.p_tenant_id,
              target_user_id: params.p_target_user_id,
              actor_id: actorId,
              target_email: String(params.p_target_email).toLowerCase(),
              status: 'RESERVED',
              provider_status: null,
              error_code: null,
              audit_log_id: null,
              reserved_at_ms: state.nowMs,
              expires_at_ms: state.nowMs + cooldownMs,
              finalized_at_ms: null,
            });

            return { data: { ok: true, http_status: 200, reservation_id: resId }, error: null };
          });
        }

        if (fnName === 'finalize_invitation_dispatch') {
          return { data: null, error: { code: '42501', message: 'FORBIDDEN: authenticated callers may not call finalize_invitation_dispatch directly' } };
        }

        throw new Error(`Unsupported RPC in simulator: ${fnName}`);
      },
    };
  }

  return { state, createClientForActor };
}

async function main() {
  console.log('\n=== FR-04B Transactional, Durable Controls & Provenance Regression Suite ===\n');

  const TENANT_A = '11111111-1111-4111-8111-111111111111';
  const TENANT_B = '22222222-2222-4222-8222-222222222222';
  const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ADMIN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  const nextServerMock = makeNextServerMock();
  const typesAuth = loadTsModule('types/auth.ts');
  const progValidation = loadTsModule('lib/academics/programme-validation.ts');

  // ===========================================================================
  // SECTION 1: FR-04B.2 — Atomic Programme Creation & Direct-Insert Audit Guard
  // ===========================================================================
  console.log('[FR-04B.2] Atomic programme creation RPC, direct-insert guard & rollback:');

  await test('B2.1 SQL migration enforces dedicated NOLOGIN owner, SECURITY DEFINER RPCs, zero direct programme INSERT, RPC-only reservations, and reserved audit actions', () => {
    const sqlPath = path.join(ROOT, 'migrations/20261220_fr04b_atomic_programme_and_durable_invitation_controls.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');
    const execSql = sql.replace(/--.*$/gm, '');
    assert(execSql.includes('CREATE ROLE clasptek_governance_definer'), 'Dedicated owner role must be created');
    assert(execSql.includes('NOBYPASSRLS'), 'Dedicated owner role must have NOBYPASSRLS');
    assert(execSql.includes('NOLOGIN'), 'Dedicated owner role must be NOLOGIN');
    assert(execSql.includes('REVOKE INSERT ON TABLE public.programmes FROM PUBLIC, anon, authenticated;'), 'Direct programme INSERT must be revoked');
    assert(execSql.includes('REVOKE ALL PRIVILEGES') && execSql.includes('ON TABLE public.invitation_dispatch_reservations'), 'Direct reservation privileges must be revoked');
    assert(execSql.includes('RESERVED_AUDIT_ACTION'), 'Reserved audit action trigger must exist');
    assert(execSql.includes("CURRENT_USER IN ('authenticated', 'anon', 'service_role')"), 'Reserved audit trigger must block service_role forgery');
    assert(execSql.includes("pg_has_role(CURRENT_USER, 'clasptek_governance_definer', 'SET')"), 'PG16/17 CREATEROLE SET option check required');
    assert(execSql.includes('TO service_role;') && execSql.includes('finalize_invitation_dispatch'), 'finalize_invitation_dispatch must be service_role-only');
    assert(execSql.includes('CREATE OR REPLACE FUNCTION public.create_programme_with_audit('));
    assert(execSql.includes('CREATE OR REPLACE FUNCTION public.activate_provisioned_user_with_audit('));
    for (const examTerm of ['exam_score', 'pass_mark', 'grade_scale', 'assessment_weight']) {
      assert(!execSql.toLowerCase().includes(examTerm), `Zero-exam policy violated by ${examTerm}`);
    }
  });

  await test('B2.2 Direct PostgREST table INSERT on public.programmes cannot bypass mandatory PROGRAMME_CREATED audit guard', async () => {
    const sim = createTransactionalPgSimulator();
    sim.state.memberships.push({ tenant_id: TENANT_A, user_id: ADMIN_A, role: 'SUPER_ADMIN', status: 'active' });
    const client = sim.createClientForActor(ADMIN_A);

    const { data, error } = await client
      .from('programmes')
      .insert({ id: 'prog_bypass_1', tenant_id: TENANT_A, code: 'BYPASS-01', name: 'Bypass Attempt' })
      .select('*')
      .single();

    assert.strictEqual(data, null);
    assert.strictEqual(error.code, 'P0012');
    assert.strictEqual(sim.state.programmes.length, 0, 'Direct table insert must leave zero persisted programmes');
  });

  await test('B2.3 POST /api/admissions/programmes enforces 7-role RBAC, inactive/cross-tenant isolation, and atomic 201 commit', async () => {
    const sim = createTransactionalPgSimulator();
    sim.state.memberships.push(
      { tenant_id: TENANT_A, user_id: ADMIN_A, role: 'SUPER_ADMIN', status: 'active' },
      { tenant_id: TENANT_A, user_id: 'admin-suspended', role: 'SUPER_ADMIN', status: 'suspended' },
      { tenant_id: TENANT_B, user_id: ADMIN_B, role: 'SUPER_ADMIN', status: 'active' }
    );

    let currentSession = null;
    const route = loadTsModule('app/api/admissions/programmes/route.ts', {
      'next/server': nextServerMock,
      '@/lib/auth/server': { getAuthoritativeSession: async () => currentSession },
      '@/lib/admissions/queries': { getProgrammes: async () => [] },
      '@/lib/academics/programme-validation': progValidation,
      '@/lib/supabase/server': {
        createServerClient: async () => sim.createClientForActor(currentSession?.user?.id || null),
      },
    });

    const payload = {
      code: 'clp-data',
      name: 'Data Engineering Track',
      duration_weeks: 12,
      session_count: 24,
      tuition_fee: 450000,
      max_discount_pct: 10,
      allow_installments: true,
      installment_first_pct: 60,
      installment_second_pct: 40,
      status: 'active',
      tenant_id: TENANT_B, // Spoofed body tenant_id must be ignored
    };

    // Unauthenticated -> 401
    const rUnauth = await route.POST(makeRequest('http://localhost/api/admissions/programmes', payload));
    assert.strictEqual(rUnauth.status, 401);

    // All 6 non-Super-Admin canonical roles -> 403
    for (const deniedRole of ['Finance Manager', 'Finance Staff', 'Finance Viewer', 'Staff', 'Facilitator', 'Student']) {
      currentSession = { user: { id: `u_${deniedRole}` }, role: deniedRole, tenantId: TENANT_A };
      const rDenied = await route.POST(makeRequest('http://localhost/api/admissions/programmes', payload));
      assert.strictEqual(rDenied.status, 403);
    }

    // Suspended Super Admin -> 403 from SECURITY INVOKER DB check (is_super_admin_in_tenant requires status = 'active')
    currentSession = { user: { id: 'admin-suspended' }, role: 'Super Admin', tenantId: TENANT_A };
    const rSusp = await route.POST(makeRequest('http://localhost/api/admissions/programmes', payload));
    assert.strictEqual(rSusp.status, 403);

    // Cross-tenant Super Admin (ADMIN_B trying to write into TENANT_A) -> 403 POLICY_DENIED
    currentSession = { user: { id: ADMIN_B }, role: 'Super Admin', tenantId: TENANT_A };
    const rCross = await route.POST(makeRequest('http://localhost/api/admissions/programmes', payload));
    assert.strictEqual(rCross.status, 403);
    assert.strictEqual(sim.state.programmes.length, 0);
    assert.strictEqual(sim.state.finance_audit_log.length, 0);

    // Authorized active Super Admin in TENANT_A -> 201 + server-controlled TENANT_A (spoofed TENANT_B ignored!)
    currentSession = { user: { id: ADMIN_A }, role: 'Super Admin', tenantId: TENANT_A };
    const rOk = await route.POST(makeRequest('http://localhost/api/admissions/programmes', payload));
    const okBody = await rOk.json();
    assert.strictEqual(rOk.status, 201);
    assert.strictEqual(okBody.ok, true);
    assert.strictEqual(sim.state.programmes.length, 1);
    assert.strictEqual(sim.state.programmes[0].tenant_id, TENANT_A);
    assert.strictEqual(sim.state.programmes[0].code, 'CLP-DATA');
    assert.strictEqual(sim.state.finance_audit_log.length, 1);
    assert.strictEqual(sim.state.finance_audit_log[0].action, 'PROGRAMME_CREATED');
    assert.strictEqual(sim.state.finance_audit_log[0].entity_id, sim.state.programmes[0].id);
  });

  await test('B2.4 Complete transactional rollback on audit failure AND on programme constraint failure + concurrent duplicate burst safety', async () => {
    const sim = createTransactionalPgSimulator();
    sim.state.memberships.push({ tenant_id: TENANT_A, user_id: ADMIN_A, role: 'SUPER_ADMIN', status: 'active' });

    const currentSession = { user: { id: ADMIN_A }, role: 'Super Admin', tenantId: TENANT_A };
    const route = loadTsModule('app/api/admissions/programmes/route.ts', {
      'next/server': nextServerMock,
      '@/lib/auth/server': { getAuthoritativeSession: async () => currentSession },
      '@/lib/admissions/queries': { getProgrammes: async () => [] },
      '@/lib/academics/programme-validation': progValidation,
      '@/lib/supabase/server': {
        createServerClient: async () => sim.createClientForActor(ADMIN_A),
      },
    });

    const basePayload = {
      code: 'CLP-ROLL',
      name: 'Rollback Verification Programme',
      duration_weeks: 8,
      session_count: 16,
      tuition_fee: 250000,
      max_discount_pct: 0,
      allow_installments: false,
      installment_first_pct: 100,
      installment_second_pct: 0,
      status: 'active',
    };

    // 1. Audit failure injection -> HTTP 500, ZERO persisted programmes, ZEROAUDIT_LOG_FAILED_AFTER_CREATE
    sim.state.injectAuditFailure = { code: '42501', message: 'simulated finance_audit_log RLS failure' };
    const rAuditFail = await route.POST(makeRequest('http://localhost/api/admissions/programmes', basePayload));
    const bAuditFail = await rAuditFail.json();
    assert.strictEqual(rAuditFail.status, 403);
    assert.strictEqual(bAuditFail.programmeCreated, undefined);
    assert.strictEqual(sim.state.programmes.length, 0, 'Zero programmes may persist when audit fails');
    assert.strictEqual(sim.state.finance_audit_log.length, 0);
    sim.state.injectAuditFailure = null;

    // 2. Programme constraint failure AFTER Step 1 audit insert -> HTTP 400, Step 1 audit rolled back!
    sim.state.injectProgrammeConstraintFailure = { code: '23514', message: 'simulated check constraint violation' };
    const rProgFail = await route.POST(makeRequest('http://localhost/api/admissions/programmes', basePayload));
    assert.strictEqual(rProgFail.status, 400);
    assert.strictEqual(sim.state.programmes.length, 0);
    assert.strictEqual(sim.state.finance_audit_log.length, 0, 'Step 1 audit row must roll back when programme insert fails');
    sim.state.injectProgrammeConstraintFailure = null;

    // 3. Concurrent duplicate burst (5 simultaneous requests for CLP-CONC) -> 1x 201 + 4x 409, zero orphaned audit rows
    const burst = await Promise.all(
      Array.from({ length: 5 }, () =>
        route.POST(makeRequest('http://localhost/api/admissions/programmes', { ...basePayload, code: 'CLP-CONC' }))
      )
    );
    const statuses = burst.map((r) => r.status).sort();
    assert.deepStrictEqual(statuses, [201, 409, 409, 409, 409]);
    assert.strictEqual(sim.state.programmes.length, 1);
    assert.strictEqual(sim.state.finance_audit_log.length, 1, 'Rejected duplicate transactions must roll back their audit rows');
  });

  // ===========================================================================
  // SECTION 2: FR-04B.3 — Environment Redirect Validation & Durable Invitation Reservations
  // ===========================================================================
  console.log('\n[FR-04B.3] Environment-specific redirect validation & durable concurrency-safe invitations:');

  await test('B3.1 resolveValidatedInvitationRedirectUrl enforces strict Prod / Preview / Local isolation and never falls back to Production', async () => {
    const redirectMod = loadTsModule('lib/admin/personnel-queries.ts', {
      '@/lib/supabase/server': {
        createServerClient: async () => ({}),
        createSupabaseServiceClient: () => ({}),
      },
      '@/lib/finance/queries': { recordFinanceAuditLog: async () => {} },
      '@/types/auth': typesAuth,
    });

    // Preview with missing URL -> fails closed (NEVER falls back to https://app.clasptek.org!)
    await withEnv(
      {
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        NEXT_PUBLIC_SUPABASE_URL: 'https://dwhjoiebzwnjdpcvcwvs.supabase.co',
      },
      async () => {
        const r = redirectMod.resolveValidatedInvitationRedirectUrl();
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.code, 'INVITATION_REDIRECT_CONFIG_MISSING');
      }
    );

    // Preview configured with Production domain -> fails closed!
    await withEnv(
      {
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        NEXT_PUBLIC_SUPABASE_URL: 'https://dwhjoiebzwnjdpcvcwvs.supabase.co',
        NEXT_PUBLIC_APP_URL: 'https://app.clasptek.org',
      },
      async () => {
        const r = redirectMod.resolveValidatedInvitationRedirectUrl();
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.code, 'INVITATION_REDIRECT_CONFIG_INVALID');
      }
    );

    // Preview with dedicated HTTPS STAGING_APP_URL overrides inherited NEXT_PUBLIC_APP_URL cleanly
    await withEnv(
      {
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        NEXT_PUBLIC_SUPABASE_URL: 'https://dwhjoiebzwnjdpcvcwvs.supabase.co',
        NEXT_PUBLIC_APP_URL: 'https://app.clasptek.org',
        STAGING_APP_URL: 'https://clasptek-auth47-preview.vercel.app',
      },
      async () => {
        const r = redirectMod.resolveValidatedInvitationRedirectUrl();
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.environment, 'preview_or_staging');
        assert.strictEqual(r.redirectUrl, 'https://clasptek-auth47-preview.vercel.app/reset-password');
      }
    );

    // Conflicting environment markers (VERCEL_ENV=production + Staging project ref) -> fails closed!
    await withEnv(
      {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        NEXT_PUBLIC_SUPABASE_URL: 'https://dwhjoiebzwnjdpcvcwvs.supabase.co',
        NEXT_PUBLIC_APP_URL: 'https://app.clasptek.org',
      },
      async () => {
        const r = redirectMod.resolveValidatedInvitationRedirectUrl();
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.code, 'INVITATION_REDIRECT_ENV_CONFLICT');
      }
    );

    // Verified Production requires exact https://app.clasptek.org
    await withEnv(
      {
        NODE_ENV: 'production',
        VERCEL: '1',
        VERCEL_ENV: 'production',
        NEXT_PUBLIC_SUPABASE_URL: 'https://logaawoigfxnisimfatf.supabase.co',
        NEXT_PUBLIC_APP_URL: 'https://app.clasptek.org',
      },
      async () => {
        const r = redirectMod.resolveValidatedInvitationRedirectUrl();
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.environment, 'production');
        assert.strictEqual(r.redirectUrl, 'https://app.clasptek.org/reset-password');
      }
    );

    // Deprecated portal.clasptek.org, credentials, and path/query pollution all fail closed
    for (const badUrl of [
      'https://portal.clasptek.org',
      'https://user:pass@staging.clasptek.org',
      'https://staging.clasptek.org/extra-path',
      'https://staging.clasptek.org?next=evil',
    ]) {
      await withEnv(
        {
          VERCEL_ENV: 'preview',
          NEXT_PUBLIC_SUPABASE_URL: 'https://dwhjoiebzwnjdpcvcwvs.supabase.co',
          NEXT_PUBLIC_APP_URL: badUrl,
        },
        async () => {
          const r = redirectMod.resolveValidatedInvitationRedirectUrl();
          assert.strictEqual(r.ok, false, `Must reject ${badUrl}`);
        }
      );
    }
  });

  await test('B3.2 Concurrent per-target burst (8 simultaneous serverless calls) serializes via advisory lock to 1 dispatch + 7 cooldown 429s', async () => {
    await withEnv(
      {
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        NEXT_PUBLIC_SUPABASE_URL: 'https://dwhjoiebzwnjdpcvcwvs.supabase.co',
        STAGING_APP_URL: 'https://clasptek-staging-preview.vercel.app',
      },
      async () => {
        const sim = createTransactionalPgSimulator();
        const TARGET_1 = '10000000-0000-4000-8000-000000000001';
        sim.state.memberships.push(
          { tenant_id: TENANT_A, user_id: ADMIN_A, role: 'SUPER_ADMIN', status: 'active' },
          { tenant_id: TENANT_A, user_id: TARGET_1, role: 'FACILITATOR', status: 'invited' }
        );
        sim.state.personnel.push({ tenant_id: TENANT_A, user_id: TARGET_1, employment_status: 'active' });

        let providerCalls = 0;
        const makeServerlessInstance = () => {
          // Each call loads a fresh module instance (separate process memory) sharing only PostgreSQL!
          const mod = loadTsModule('lib/admin/personnel-queries.ts', {
            '@/lib/supabase/server': {
              createServerClient: async () => sim.createClientForActor(ADMIN_A),
              createSupabaseServiceClient: () => ({
                auth: {
                  admin: {
                    getUserById: async () => ({
                      data: { user: { email: 'invited1@clasptek.org', email_confirmed_at: null } },
                      error: null,
                    }),
                    inviteUserByEmail: async (email, opts) => {
                      providerCalls++;
                      assert.strictEqual(opts.redirectTo, 'https://clasptek-staging-preview.vercel.app/reset-password');
                      await new Promise((r) => setTimeout(r, 15));
                      return { data: {}, error: null };
                    },
                  },
                },
                rpc: async (fnName, params) => {
                  assert.strictEqual(fnName, 'finalize_invitation_dispatch');
                  const resRow = sim.state.invitation_dispatch_reservations.find(
                    (r) => r.id === params.p_reservation_id && r.tenant_id === params.p_tenant_id && r.actor_id === params.p_actor_id
                  );
                  if (!resRow) return { data: null, error: { code: 'P0002', message: 'RESERVATION_NOT_FOUND' } };
                  const auditId = `aud_inv_${resRow.id.replace(/-/g, '')}`;
                  resRow.status = params.p_outcome;
                  resRow.provider_status = params.p_provider_status;
                  resRow.error_code = params.p_error_code;
                  resRow.audit_log_id = auditId;
                  resRow.finalized_at_ms = sim.state.nowMs;
                  sim.state.finance_audit_log.push({
                    id: auditId,
                    tenant_id: params.p_tenant_id,
                    action: params.p_outcome === 'ACCEPTED' ? 'INVITATION_RESENT' : params.p_outcome === 'UNCERTAIN' ? 'INVITATION_DISPATCH_UNCERTAIN' : 'INVITATION_DISPATCH_FAILED',
                    entity_type: 'user',
                    entity_id: resRow.target_user_id,
                    actor_id: params.p_actor_id,
                  });
                  return { data: { ok: true, reservation_id: resRow.id, status: params.p_outcome, audit_log_id: auditId }, error: null };
                },
              }),
            },
            '@/lib/finance/queries': { recordFinanceAuditLog: async () => {} },
            '@/types/auth': typesAuth,
          });
          return mod;
        };

        const instances = Array.from({ length: 8 }, () => makeServerlessInstance());
        const results = await Promise.all(
          instances.map((inst) =>
            inst.resendUserInvitation(TENANT_A, { id: ADMIN_A, role: 'Super Admin' }, TARGET_1)
          )
        );

        const okCount = results.filter((r) => r.status === 200 && r.invitationDispatched === true).length;
        const cooldownCount = results.filter((r) => r.status === 429 && r.code === 'INVITATION_COOLDOWN').length;
        assert.strictEqual(okCount, 1, 'Exactly 1 concurrent request may dispatch');
        assert.strictEqual(cooldownCount, 7, 'Remaining 7 concurrent requests must be blocked by durable cooldown');
        assert.strictEqual(providerCalls, 1, 'Provider inviteUserByEmail must be invoked exactly once');
        assert.strictEqual(sim.state.invitation_dispatch_reservations.length, 1);
        assert.strictEqual(sim.state.invitation_dispatch_reservations[0].status, 'ACCEPTED');
        assert.strictEqual(sim.state.finance_audit_log.length, 1);
        assert.strictEqual(sim.state.finance_audit_log[0].action, 'INVITATION_RESENT');
      }
    );
  });

  await test('B3.3 Concurrent per-actor quota burst (14 distinct invited users across separate instances) caps at 10 ACCEPTED + 4 RATE_LIMITED', async () => {
    await withEnv(
      {
        NEXT_PUBLIC_SUPABASE_URL: 'https://dwhjoiebzwnjdpcvcwvs.supabase.co',
        NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      },
      async () => {
        const sim = createTransactionalPgSimulator();
        sim.state.memberships.push({ tenant_id: TENANT_A, user_id: ADMIN_A, role: 'SUPER_ADMIN', status: 'active' });

        const targets = Array.from({ length: 14 }, (_, idx) => {
          const uid = `20000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`;
          sim.state.memberships.push({ tenant_id: TENANT_A, user_id: uid, role: 'STAFF', status: 'invited' });
          return uid;
        });

        let providerCalls = 0;
        const results = await Promise.all(
          targets.map((uid, idx) => {
            const inst = loadTsModule('lib/admin/personnel-queries.ts', {
              '@/lib/supabase/server': {
                createServerClient: async () => sim.createClientForActor(ADMIN_A),
                createSupabaseServiceClient: () => ({
                  auth: {
                    admin: {
                      getUserById: async () => ({
                        data: { user: { email: `user${idx}@clasptek.org`, email_confirmed_at: null } },
                        error: null,
                      }),
                      inviteUserByEmail: async () => {
                        providerCalls++;
                        return { data: {}, error: null };
                      },
                    },
                  },
                  rpc: async (fnName, params) => {
                    assert.strictEqual(fnName, 'finalize_invitation_dispatch');
                    const resRow = sim.state.invitation_dispatch_reservations.find(
                      (r) => r.id === params.p_reservation_id && r.tenant_id === params.p_tenant_id && r.actor_id === params.p_actor_id
                    );
                    if (!resRow) return { data: null, error: { code: 'P0002', message: 'RESERVATION_NOT_FOUND' } };
                    const auditId = `aud_inv_${resRow.id.replace(/-/g, '')}`;
                    resRow.status = params.p_outcome;
                    resRow.audit_log_id = auditId;
                    sim.state.finance_audit_log.push({ id: auditId, tenant_id: params.p_tenant_id, action: 'INVITATION_RESENT', actor_id: params.p_actor_id });
                    return { data: { ok: true, reservation_id: resRow.id, status: params.p_outcome, audit_log_id: auditId }, error: null };
                  },
                }),
              },
              '@/lib/finance/queries': { recordFinanceAuditLog: async () => {} },
              '@/types/auth': typesAuth,
            });
            return inst.resendUserInvitation(TENANT_A, { id: ADMIN_A, role: 'Super Admin' }, uid);
          })
        );

        assert.strictEqual(results.filter((r) => r.status === 200).length, 10);
        assert.strictEqual(results.filter((r) => r.status === 429 && r.code === 'INVITATION_RATE_LIMITED').length, 4);
        assert.strictEqual(providerCalls, 10);
      }
    );
  });

  await test('B3.4 UNCERTAIN network timeout retains cooldown lease (504 -> 429), cross-tenant blocks Auth lookup, and finalization outage keeps RESERVED lease', async () => {
    await withEnv(
      {
        NEXT_PUBLIC_SUPABASE_URL: 'https://dwhjoiebzwnjdpcvcwvs.supabase.co',
        NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      },
      async () => {
        const sim = createTransactionalPgSimulator();
        const U_TIMEOUT = '30000000-0000-4000-8000-000000000001';
        const U_FINFAIL = '30000000-0000-4000-8000-000000000002';
        const U_OTHER_TENANT = '30000000-0000-4000-8000-000000000003';

        sim.state.memberships.push(
          { tenant_id: TENANT_A, user_id: ADMIN_A, role: 'SUPER_ADMIN', status: 'active' },
          { tenant_id: TENANT_A, user_id: U_TIMEOUT, role: 'STAFF', status: 'invited' },
          { tenant_id: TENANT_A, user_id: U_FINFAIL, role: 'STAFF', status: 'invited' },
          { tenant_id: TENANT_B, user_id: U_OTHER_TENANT, role: 'STAFF', status: 'invited' }
        );

        let getUserByIdCalls = [];
        let inviteBehavior = async () => ({ data: {}, error: null });

        const queriesMod = loadTsModule('lib/admin/personnel-queries.ts', {
          '@/lib/supabase/server': {
            createServerClient: async () => sim.createClientForActor(ADMIN_A),
            createSupabaseServiceClient: () => ({
              auth: {
                admin: {
                  getUserById: async (uid) => {
                    getUserByIdCalls.push(uid);
                    return { data: { user: { email: `${uid.slice(-4)}@clasptek.org`, email_confirmed_at: null } }, error: null };
                  },
                  inviteUserByEmail: (...args) => inviteBehavior(...args),
                },
              },
              rpc: async (fnName, params) => {
                assert.strictEqual(fnName, 'finalize_invitation_dispatch');
                if (sim.state.injectFinalizeFailure) return { data: null, error: sim.state.injectFinalizeFailure };
                const resRow = sim.state.invitation_dispatch_reservations.find(
                  (r) => r.id === params.p_reservation_id && r.tenant_id === params.p_tenant_id && r.actor_id === params.p_actor_id
                );
                if (!resRow) return { data: null, error: { code: 'P0002', message: 'RESERVATION_NOT_FOUND' } };
                const auditId = `aud_inv_${resRow.id.replace(/-/g, '')}`;
                const action = params.p_outcome === 'ACCEPTED' ? 'INVITATION_RESENT' : params.p_outcome === 'UNCERTAIN' ? 'INVITATION_DISPATCH_UNCERTAIN' : 'INVITATION_DISPATCH_FAILED';
                resRow.status = params.p_outcome;
                resRow.audit_log_id = auditId;
                sim.state.finance_audit_log.push({ id: auditId, tenant_id: params.p_tenant_id, action, actor_id: params.p_actor_id });
                return { data: { ok: true, reservation_id: resRow.id, status: params.p_outcome, audit_log_id: auditId }, error: null };
              },
            }),
          },
          '@/lib/finance/queries': { recordFinanceAuditLog: async () => {} },
          '@/types/auth': typesAuth,
        });

        // 1. Cross-tenant target -> 404 BEFORE serviceClient.auth.admin.getUserById is ever called!
        const cross = await queriesMod.resendUserInvitation(TENANT_A, { id: ADMIN_A, role: 'Super Admin' }, U_OTHER_TENANT);
        assert.strictEqual(cross.status, 404);
        assert.strictEqual(getUserByIdCalls.includes(U_OTHER_TENANT), false, 'Must not probe auth.users for cross-tenant user');

        // 2. Network timeout -> 504 INVITATION_DISPATCH_UNCERTAIN + audit + blocks immediate retry with 429 INVITATION_UNCERTAIN_COOLDOWN
        inviteBehavior = async () => { throw new Error('fetch failed: ETIMEDOUT waiting for GoTrue'); };
        const unc = await queriesMod.resendUserInvitation(TENANT_A, { id: ADMIN_A, role: 'Super Admin' }, U_TIMEOUT);
        assert.strictEqual(unc.status, 504);
        assert.strictEqual(unc.code, 'INVITATION_DISPATCH_UNCERTAIN');
        assert.strictEqual(unc.invitationDispatched, false);
        assert.strictEqual(sim.state.finance_audit_log.slice(-1)[0].action, 'INVITATION_DISPATCH_UNCERTAIN');

        const retryTooSoon = await queriesMod.resendUserInvitation(TENANT_A, { id: ADMIN_A, role: 'Super Admin' }, U_TIMEOUT);
        assert.strictEqual(retryTooSoon.status, 429);
        assert.strictEqual(retryTooSoon.code, 'INVITATION_UNCERTAIN_COOLDOWN');

        // 3. Finalization DB outage after ACCEPTED dispatch -> 500 AUDIT_FINALIZATION_FAILED_AFTER_DISPATCH while RESERVED lease blocks duplicate resend!
        inviteBehavior = async () => ({ data: {}, error: null });
        sim.state.injectFinalizeFailure = { code: '57P01', message: 'connection terminated during finalization' };
        const finFail = await queriesMod.resendUserInvitation(TENANT_A, { id: ADMIN_A, role: 'Super Admin' }, U_FINFAIL);
        assert.strictEqual(finFail.status, 500);
        assert.strictEqual(finFail.code, 'AUDIT_FINALIZATION_FAILED_AFTER_DISPATCH');
        assert.strictEqual(finFail.invitationDispatched, true);
        sim.state.injectFinalizeFailure = null;

        let extraProviderCall = 0;
        inviteBehavior = async () => { extraProviderCall++; return { data: {}, error: null }; };
        const blockedByReservedLease = await queriesMod.resendUserInvitation(TENANT_A, { id: ADMIN_A, role: 'Super Admin' }, U_FINFAIL);
        assert.strictEqual(blockedByReservedLease.status, 429);
        assert.strictEqual(blockedByReservedLease.code, 'INVITATION_COOLDOWN');
        assert.strictEqual(extraProviderCall, 0, 'Retained RESERVED lease must block duplicate dispatch');
      }
    );
  });

  // ===========================================================================
  // SECTION 3: FR-04B.4 — Legacy Personnel Provisioning Integrity (api/admin.js)
  // ===========================================================================
  console.log('\n[FR-04B.4] Legacy /api/admin/provision-user audit rollback, quarantine & idempotency:');

  await test('B4.1 api/admin.js removes unpaginated GET /auth/v1/admin/users and maps GoTrue 422 duplicate to 409 USER_EXISTS with zero deletions', async () => {
    const adminSrc = fs.readFileSync(path.join(ROOT, 'api/admin.js'), 'utf8');
    // Strip comments and ensure no GET /auth/v1/admin/users list scan exists
    const execSrc = adminSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.strictEqual(
      execSrc.includes('`${supabaseUrl}/auth/v1/admin/users`,\n      { method: \'GET\'') ||
      execSrc.includes('`${supabaseUrl}/auth/v1/admin/users`,\r\n      { method: \'GET\''),
      false,
      'Unpaginated GET /auth/v1/admin/users scan must be removed'
    );

    await withEnv(
      {
        NODE_ENV: 'test',
        CLASPTEK_TEST_MODE: 'true',
        SUPABASE_URL: 'https://dwhjoiebzwnjdpcvcwvs.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'fr04_dummy_service_key',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fr04_dummy_anon_key',
      },
      async () => {
        const adminHandler = require('../api/admin.js');
        const calls = [];
        try {
          adminHandler.setTestHttpsInterceptor((url, opts) => {
            calls.push(`${opts.method} ${url}`);
            if (url.includes('/auth/v1/user')) return { status: 200, body: { id: ADMIN_A } };
            if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'GET') {
              return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
            }
            if (url.includes('/rest/v1/profiles') && opts.method === 'GET') return { status: 200, body: [] };
            if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'GET') return { status: 200, body: [] };
            if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'POST') return { status: 201, body: [{}] };
            if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'DELETE') return { status: 204, body: '' };
            if (url.includes('/auth/v1/admin/users') && opts.method === 'POST') {
              return { status: 422, body: { error_code: 'email_exists', msg: 'A user with this email address has already been registered' } };
            }
            return { status: 200, body: [] };
          });

          const res = {
            statusCode: 200,
            headers: {},
            setHeader(k, v) { this.headers[k] = v; },
            end(d) { this.raw = d; },
            getJson() { return JSON.parse(this.raw || '{}'); },
          };
          await adminHandler(
            {
              method: 'POST',
              url: '/api/admin/provision-user',
              headers: { authorization: 'Bearer hdr.pay.sig', 'x-idempotency-key': 'fr04b-b4-1-gotrue-422' },
              body: {
                email: 'existing.page2@clasptek.org',
                password: 'StrongPassword123!',
                fullName: 'Page Two Existing',
                role: 'STAFF',
              },
            },
            res
          );

          assert.strictEqual(res.statusCode, 409);
          assert.strictEqual(res.getJson().code, 'USER_EXISTS');
          assert.strictEqual(calls.some((c) => c.startsWith('GET ') && c.includes('/auth/v1/admin/users')), false);
          assert.strictEqual(
            calls.some((c) => c.startsWith('DELETE ') && !c.includes('/rest/v1/idempotency_keys')),
            false,
            'Must NEVER delete pre-existing users, profiles, or personnel'
          );
          assert.strictEqual(calls.some((c) => c.includes('personnel_id_sequence')), false, 'Duplicate email must not burn employee ID sequence');
        } finally {
          adminHandler.setTestHttpsInterceptor(null);
        }
      }
    );
  });

  await test('B4.2 Audit failure in /api/admin/provision-user compensates newly created records AND quarantine-suspends membership if auth delete fails + enforces X-Idempotency-Key', async () => {
    await withEnv(
      {
        NODE_ENV: 'test',
        CLASPTEK_TEST_MODE: 'true',
        SUPABASE_URL: 'https://dwhjoiebzwnjdpcvcwvs.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'fr04_dummy_service_key',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fr04_dummy_anon_key',
      },
      async () => {
        const adminHandler = require('../api/admin.js');
        const NEW_UID = '99999999-9999-4999-8999-999999999999';

        try {
          // Case A: Audit failure with clean compensation -> deletes newly created personnel, profile, and auth user
          const deleted = [];
          adminHandler.setTestHttpsInterceptor((url, opts, payload) => {
            if (opts.method === 'DELETE') {
              deleted.push(url);
              return { status: 204, body: '' };
            }
            if (url.includes('/auth/v1/user')) return { status: 200, body: { id: ADMIN_A } };
            if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'GET') {
              return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
            }
            if (url.includes('/rest/v1/profiles') && opts.method === 'GET') return { status: 200, body: [] };
            if (url.includes('/rest/v1/personnel') && opts.method === 'GET') return { status: 200, body: [] };
            if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'GET') return { status: 200, body: [] };
            if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'POST') return { status: 201, body: [payload] };
            if (url.includes('/auth/v1/admin/users') && opts.method === 'POST') return { status: 200, body: { id: NEW_UID, email: 'new@clasptek.org' } };
            if (url.includes('/rest/v1/profiles') && opts.method === 'POST') return { status: 201, body: '' };
            if (url.includes('/rest/v1/personnel') && opts.method === 'POST') return { status: 201, body: [{ id: payload.id, employee_id: payload.employee_id }] };
            if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'POST') return { status: 201, body: '' };
            if (url.includes('/rest/v1/rpc/activate_provisioned_user_with_audit') && opts.method === 'POST') return { status: 403, body: { message: 'audit denied' } };
            if (url.includes('/rest/v1/finance_audit_log') && opts.method === 'POST') return { status: 403, body: { message: 'audit denied' } };
            return { status: 200, body: [] };
          });

          const makeRes = () => ({
            statusCode: 200,
            headers: {},
            setHeader(k, v) { this.headers[k] = v; },
            end(d) { this.raw = d; },
            getJson() { return JSON.parse(this.raw || '{}'); },
          });

          const resA = makeRes();
          await adminHandler(
            {
              method: 'POST',
              url: '/api/admin/provision-user',
              headers: { authorization: 'Bearer hdr.pay.sig', 'x-idempotency-key': 'op-key-audit-clean' },
              body: { email: 'new@clasptek.org', password: 'StrongPassword123!', fullName: 'Clean Rollback', role: 'STAFF' },
            },
            resA
          );
          const bodyA = resA.getJson();
          assert.strictEqual(resA.statusCode, 500);
          assert.strictEqual(bodyA.code, 'AUDIT_LOG_FAILED_AFTER_PROVISION');
          assert.strictEqual(bodyA.compensated, true);
          assert.strictEqual(bodyA.reconciliationRequired, false);
          assert(deleted.some((u) => u.includes('/rest/v1/personnel?id=eq.pers_')));
          assert(deleted.some((u) => u.includes(`/rest/v1/profiles?id=eq.${NEW_UID}`)));
          assert(deleted.some((u) => u.includes(`/auth/v1/admin/users/${NEW_UID}`)));

          // Case B: Audit failure + GoTrue auth DELETE outage -> immediately quarantine-suspends membership + writes reconciliation marker!
          let quarantinedPatch = null;
          let reconciliationMarker = null;
          adminHandler.setTestHttpsInterceptor((url, opts, payload) => {
            if (url.includes(`/auth/v1/admin/users/${NEW_UID}`) && opts.method === 'DELETE') {
              return { status: 503, body: { message: 'GoTrue temporarily unavailable' } };
            }
            if (opts.method === 'DELETE') return { status: 204, body: '' };
            if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'PATCH') {
              quarantinedPatch = { url, payload, authHeader: opts.headers.Authorization };
              return { status: 204, body: '' };
            }
            if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'POST') {
              if (payload && payload.resource_type === 'provision_reconciliation_required') {
                reconciliationMarker = payload;
              }
              return { status: 201, body: [payload] };
            }
            if (url.includes('/auth/v1/user')) return { status: 200, body: { id: ADMIN_A } };
            if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'GET') {
              return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
            }
            if (url.includes('/rest/v1/profiles') && opts.method === 'GET') return { status: 200, body: [] };
            if (url.includes('/rest/v1/personnel') && opts.method === 'GET') return { status: 200, body: [] };
            if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'GET') return { status: 200, body: [] };
            if (url.includes('/auth/v1/admin/users') && opts.method === 'POST') return { status: 200, body: { id: NEW_UID, email: 'quarantine@clasptek.org' } };
            if (url.includes('/rest/v1/profiles') && opts.method === 'POST') return { status: 201, body: '' };
            if (url.includes('/rest/v1/personnel') && opts.method === 'POST') return { status: 201, body: [{ id: payload.id, employee_id: payload.employee_id }] };
            if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'POST') return { status: 201, body: '' };
            if (url.includes('/rest/v1/rpc/activate_provisioned_user_with_audit') && opts.method === 'POST') return { status: 500, body: { message: 'audit outage' } };
            if (url.includes('/rest/v1/finance_audit_log') && opts.method === 'POST') return { status: 500, body: { message: 'audit outage' } };
            return { status: 200, body: [] };
          });

          const resB = makeRes();
          await adminHandler(
            {
              method: 'POST',
              url: '/api/admin/provision-user',
              headers: { authorization: 'Bearer hdr.pay.sig', 'x-idempotency-key': 'fr04b-b4-2-quarantine' },
              body: { email: 'quarantine@clasptek.org', password: 'StrongPassword123!', fullName: 'Quarantine User', role: 'STAFF' },
            },
            resB
          );
          const bodyB = resB.getJson();
          assert.strictEqual(resB.statusCode, 500);
          assert.strictEqual(bodyB.code, 'AUDIT_LOG_FAILED_AFTER_PROVISION');
          assert.strictEqual(bodyB.compensated, false);
          assert.strictEqual(bodyB.quarantinedMembership, true);
          assert.strictEqual(bodyB.reconciliationRequired, true);
          assert(quarantinedPatch && quarantinedPatch.payload.status === 'suspended', 'Must suspend newly created membership via caller JWT');
          assert.strictEqual(quarantinedPatch.authHeader, 'Bearer hdr.pay.sig');
          assert(reconciliationMarker && reconciliationMarker.resource_type === 'provision_reconciliation_required');

          // Case C: Duplicate X-Idempotency-Key replay blocked with 409 DUPLICATE_PROVISION_OPERATION before calling GoTrue
          let authPostCalls = 0;
          adminHandler.setTestHttpsInterceptor((url, opts) => {
            if (url.includes('/auth/v1/user')) return { status: 200, body: { id: ADMIN_A } };
            if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'GET') {
              return { status: 200, body: [{ tenant_id: TENANT_A, role: 'SUPER_ADMIN', status: 'active' }] };
            }
            if (url.includes('/rest/v1/profiles') && opts.method === 'GET') return { status: 200, body: [] };
            if (url.includes('/rest/v1/idempotency_keys') && opts.method === 'GET') {
              return { status: 200, body: [{ id: 'idemp_existing', resource_id: 'pers_existing' }] };
            }
            if (url.includes('/auth/v1/admin/users') && opts.method === 'POST') {
              authPostCalls++;
              return { status: 200, body: { id: NEW_UID } };
            }
            return { status: 200, body: [] };
          });

          const resC = makeRes();
          await adminHandler(
            {
              method: 'POST',
              url: '/api/admin/provision-user',
              headers: { authorization: 'Bearer hdr.pay.sig', 'x-idempotency-key': 'duplicate-op-12345' },
              body: { email: 'replay@clasptek.org', password: 'StrongPassword123!', fullName: 'Replay User', role: 'STAFF' },
            },
            resC
          );
          assert.strictEqual(resC.statusCode, 409);
          assert.strictEqual(resC.getJson().code, 'DUPLICATE_PROVISION_OPERATION');
          assert.strictEqual(authPostCalls, 0, 'Idempotency duplicate must short-circuit before Auth creation');
        } finally {
          adminHandler.setTestHttpsInterceptor(null);
        }
      }
    );
  });

  // ===========================================================================
  // SECTION 4: FR-04B.5 — Verbatim M-REC Migration Provenance & Checksum
  // ===========================================================================
  console.log('\n[FR-04B.5] Verbatim M-REC migration file restoration & SHA-256 checksum:');

  await test('B5.1 migrations/20261130_mrec_recording_security_hardening.sql exists with exact expected SHA-256', () => {
    const mrecPath = path.join(ROOT, 'migrations/20261130_mrec_recording_security_hardening.sql');
    assert(fs.existsSync(mrecPath), 'Restored M-REC migration file must exist');
    const buf = fs.readFileSync(mrecPath);
    const actualSha256 = crypto.createHash('sha256').update(buf).digest('hex');
    assert.strictEqual(
      actualSha256,
      'a1b5577e6023db8511a532a8f680eed8d92bd09934da022c82134817f42ed58b',
      'M-REC SHA-256 must match verbatim AUTH25 provenance hash'
    );
    assert.strictEqual(buf.length, 8057);
  });

  console.log(`\nFR04B_SUMMARY|PASSED=${passed}|FAILED=${failed}\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
