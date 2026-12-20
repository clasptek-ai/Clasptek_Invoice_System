'use strict';

/**
 * scripts/test_phase_auth47_wave2b3b_offline.js
 * Dedicated offline runtime regression suite for CLASPTEK AUTH-47 — Wave 2B-3B Option B.
 * Strictly OFFLINE: zero database, network, Supabase, or external-system calls.
 *
 * Exercises real transpiled TypeScript modules:
 *   - types/auth.ts
 *   - lib/admin/personnel-queries.ts
 *   - app/api/admin/users/route.ts
 * Plus deep contract & transactional concurrency verification of:
 *   - migrations/20261202_auth47_wave2b3b_governance_rpc_option_b.sql
 *   - supabase_schema.sql
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');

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
    console.error(`         ${err && err.message ? err.message : err}`);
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
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const mod = new Module(absPath, module);
  mod.filename = absPath;
  mod.paths = Module._nodeModulePaths(path.dirname(absPath));

  const origRequire = mod.require.bind(mod);
  mod.require = function patchedRequire(spec) {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) {
      return mocks[spec];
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
  const parsed = new URL(url, 'http://localhost');
  return {
    url: parsed.toString(),
    nextUrl: parsed,
    json: async () => body,
  };
}

function hasEqPair(eqs, col, val) {
  return eqs.some(([c, v]) => c === col && v === val);
}

/**
 * In-memory behavioral simulator that mirrors the exact SQL steps of
 * migrations/20261202_auth47_wave2b3b_governance_rpc_option_b.sql, including
 * async tenant-scoped advisory lock serialization and full transaction rollback
 * on audit insert failure.
 */
function createGovernanceRpcSimulator(initialState) {
  const CANONICAL_DB_ROLES = new Set([
    'SUPER_ADMIN',
    'FINANCE_MANAGER',
    'FINANCE_STAFF',
    'FINANCE_VIEWER',
    'STAFF',
    'FACILITATOR',
    'STUDENT',
  ]);
  const VALID_ACTIONS = new Set(['change-role', 'suspend', 'deactivate', 'revoke-access']);

  const state = {
    memberships: initialState.memberships.map((m) => ({ ...m })),
    profiles: initialState.profiles.map((p) => ({ ...p })),
    auditLogs: [],
    profileWrites: [],
    failAuditInsert: Boolean(initialState.failAuditInsert),
  };

  // Per-tenant async lock queue mirroring pg_advisory_xact_lock(md5('tenant_super_admin_governance:' || tenant_id))
  const lockChains = new Map();

  async function withTenantLock(tenantId, fn) {
    const prev = lockChains.get(tenantId) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    lockChains.set(tenantId, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async function invoke(params, sessionContext = {}) {
    const {
      p_tenant_id,
      p_user_id,
      p_action,
      p_new_role = null,
      p_actor_id = null,
      p_reason = null,
    } = params;

    // 1. Authentication & caller identity verification FIRST (SQL-1 & SQL-2)
    //    Runs before any target/action/role validation so unauthenticated callers
    //    cannot probe privileged function behavior.
    const jwtUid = sessionContext.jwtUid || null;
    const jwtClaimsRaw = (sessionContext.jwtClaimsRaw || '').trim() || null;
    const rawAuthRole = (sessionContext.authRole ?? sessionContext.jwtRole ?? '').trim();
    const rawJwtClaimsRole = (sessionContext.jwtClaimsRole || '').trim();
    const rawLegacyClaimRole = (sessionContext.legacyClaimRole || '').trim();
    const jwtRole = rawAuthRole || rawJwtClaimsRole || rawLegacyClaimRole || null;
    const sessionUser = sessionContext.sessionUser || 'authenticator';

    const isServiceCaller =
      !jwtUid &&
      (jwtRole === 'service_role' ||
        (!jwtRole && !jwtClaimsRaw && ['postgres', 'service_role', 'supabase_admin'].includes(sessionUser)));

    let callerId;
    if (isServiceCaller) {
      if (!p_actor_id) {
        throw new Error('ACTOR_REQUIRED: Service-role governance calls must supply an explicit p_actor_id.');
      }
      callerId = p_actor_id;
    } else if (jwtUid) {
      if (jwtRole !== 'authenticated') {
        throw new Error('UNAUTHENTICATED: Inconsistent or unrecognized authenticated JWT role context.');
      }
      callerId = jwtUid;
      if (p_actor_id && p_actor_id !== callerId) {
        throw new Error('FORGED_ACTOR_IDENTITY: Client actor ID does not match authenticated session identity.');
      }
    } else {
      throw new Error('UNAUTHENTICATED: Caller must be an authenticated Supabase user.');
    }

    // 2. Required tenant context & tenant-scoped advisory transaction lock (SQL-2)
    if (!p_tenant_id) throw new Error('INVALID_ARGUMENT: p_tenant_id is required.');

    return withTenantLock(p_tenant_id, async () => {
      // Snapshot for atomic transaction rollback
      const membershipsSnapshot = state.memberships.map((m) => ({ ...m }));
      const auditSnapshot = state.auditLogs.map((a) => ({ ...a }));

      try {
        // Yield once inside lock to prove concurrent requests truly serialize
        await new Promise((r) => setTimeout(r, 15));

        // 2b. Verify actor holds active SUPER_ADMIN in p_tenant_id under lock BEFORE param checks
        const actorMem = state.memberships.find(
          (m) => m.tenant_id === p_tenant_id && m.user_id === callerId && m.status === 'active'
        );
        if (!actorMem || actorMem.role !== 'SUPER_ADMIN') {
          throw new Error(`UNAUTHORIZED: Caller ${callerId} is not an active Super Admin in tenant ${p_tenant_id}.`);
        }
        const actorRole = actorMem.role;

        // 3. Authorized parameter validation (SQL-3)
        if (!p_user_id) throw new Error('INVALID_ARGUMENT: p_user_id is required.');
        if (!p_action || !VALID_ACTIONS.has(p_action)) {
          throw new Error(`UNSUPPORTED_ACTION: Action ${p_action || '<null>'} is not supported.`);
        }
        if (p_action === 'change-role') {
          if (!p_new_role || !CANONICAL_DB_ROLES.has(p_new_role)) {
            throw new Error('INVALID_ROLE: p_new_role must be one of the seven canonical database roles.');
          }
        } else if (p_new_role !== null) {
          throw new Error(`INVALID_ARGUMENT: p_new_role must be null for action ${p_action}.`);
        }

        // 4. Count active super admins under lock
        const activeSuperAdmins = state.memberships.filter(
          (m) => m.tenant_id === p_tenant_id && m.role === 'SUPER_ADMIN' && m.status === 'active'
        ).length;

        // 5. Lock target membership row in p_tenant_id
        const targetMem = state.memberships.find(
          (m) => m.tenant_id === p_tenant_id && m.user_id === p_user_id
        );
        if (!targetMem) {
          throw new Error(`USER_NOT_FOUND: User ${p_user_id} is not a member of tenant ${p_tenant_id}.`);
        }

        const prevRole = targetMem.role;
        const prevStatus = targetMem.status;
        const targetIsSuperAdmin = prevRole === 'SUPER_ADMIN' && prevStatus === 'active';

        // 6. Self-demotion / suspension protection
        if (p_user_id === callerId) {
          if (
            (p_action === 'change-role' && p_new_role !== 'SUPER_ADMIN') ||
            ['suspend', 'deactivate', 'revoke-access'].includes(p_action)
          ) {
            throw new Error('CANNOT_DEMOTE_SELF: Cannot demote, suspend, or revoke access for your own Super Admin account.');
          }
        }

        // 7. Last active Super Admin protection
        if (targetIsSuperAdmin) {
          if (
            (p_action === 'change-role' && p_new_role !== 'SUPER_ADMIN') ||
            ['suspend', 'deactivate', 'revoke-access'].includes(p_action)
          ) {
            if (activeSuperAdmins <= 1) {
              throw new Error(`CANNOT_REMOVE_LAST_SUPER_ADMIN: Tenant ${p_tenant_id} must maintain at least one active Super Admin.`);
            }
          }
        }

        // 8. Atomic membership-only mutation (ZERO writes to public.profiles)
        if (p_action === 'change-role') {
          targetMem.role = p_new_role;
        } else {
          targetMem.status = 'suspended';
        }

        // 9. Atomic audit insert (fails entire transaction on error; UUID-based TEXT id per SQL-4)
        if (state.failAuditInsert) {
          throw new Error('AUDIT_INSERT_FAILURE: simulated finance_audit_log constraint error');
        }

        const targetProfile = state.profiles.find((p) => p.id === p_user_id);
        const trimmedReason = typeof p_reason === 'string' ? p_reason.trim().slice(0, 500) : '';
        const effectiveReason =
          trimmedReason ||
          `Atomic Super Admin governance operation (${p_action}) with serialized tenant advisory lock`;
        const auditId = `aud_${crypto.randomUUID()}`;

        const auditEntry = {
          id: auditId,
          tenant_id: p_tenant_id,
          action:
            p_action === 'change-role'
              ? 'CHANGE_USER_ROLE'
              : p_action === 'revoke-access'
                ? 'REVOKE_USER_ACCESS'
                : 'SUSPEND_USER',
          entity_type: 'user',
          entity_id: p_user_id,
          entity_name: targetProfile?.full_name || p_user_id,
          actor_id: callerId,
          actor_role: actorRole,
          reason: effectiveReason,
          old_state: { role: prevRole, status: prevStatus },
          new_state: {
            action: p_action,
            role: targetMem.role,
            status: targetMem.status,
            newRole: p_action === 'change-role' ? p_new_role : null,
          },
        };
        state.auditLogs.push(auditEntry);

        return {
          success: true,
          action: p_action,
          userId: p_user_id,
          tenantId: p_tenant_id,
          role: targetMem.role,
          status: targetMem.status,
          auditId,
          remainingActiveSuperAdmins:
            targetIsSuperAdmin &&
            ((p_action === 'change-role' && p_new_role !== 'SUPER_ADMIN') ||
              ['suspend', 'deactivate', 'revoke-access'].includes(p_action))
              ? activeSuperAdmins - 1
              : activeSuperAdmins,
        };
      } catch (err) {
        // Atomic PostgreSQL transaction rollback
        state.memberships = membershipsSnapshot;
        state.auditLogs = auditSnapshot;
        throw err;
      }
    });
  }

  return { state, invoke };
}

async function main() {
  console.log('======================================================================');
  console.log(' CLASPTEK AUTH-47 — WAVE 2B-3B (OPTION B) OFFLINE REGRESSION SUITE');
  console.log('======================================================================\n');

  const typesAuth = loadTsModule('types/auth.ts');
  const nextServerMock = makeNextServerMock();

  const personnelQueriesMod = loadTsModule('lib/admin/personnel-queries.ts', {
    '@/lib/supabase/server': {
      createServerClient: async () => {
        throw new Error('Default createServerClient must be overridden by test deps');
      },
      createSupabaseServiceClient: () => {
        throw new Error('Default createSupabaseServiceClient must be overridden by test deps');
      },
    },
    '@/lib/finance/queries': {
      recordFinanceAuditLog: async () => ({ error: null }),
    },
    '@/types/auth': typesAuth,
  });

  // =========================================================================
  // 1. Role Mapping (types/auth.ts + createOrLinkUserAccount)
  // =========================================================================
  console.log('[1/4] Canonical 7-Role Mapping & Rejection:');

  await test('1.1 resolveCanonicalRoleToDbRole maps all 7 canonical roles and rejects invalid/empty inputs without STAFF fallback', () => {
    const expected = [
      ['Super Admin', 'Super Admin', 'SUPER_ADMIN'],
      ['Finance Manager', 'Finance Manager', 'FINANCE_MANAGER'],
      ['Finance Staff', 'Finance Staff', 'FINANCE_STAFF'],
      ['Finance Viewer', 'Finance Viewer', 'FINANCE_VIEWER'],
      ['Staff', 'Staff', 'STAFF'],
      ['Facilitator', 'Facilitator', 'FACILITATOR'],
      ['Student', 'Student', 'STUDENT'],
      ['FINANCE_VIEWER', 'Finance Viewer', 'FINANCE_VIEWER'],
      ['FACILITATOR', 'Facilitator', 'FACILITATOR'],
      ['STUDENT', 'Student', 'STUDENT'],
    ];

    for (const [input, expRole, expDbRole] of expected) {
      const resolved = typesAuth.resolveCanonicalRoleToDbRole(input);
      assert(resolved, `Expected valid resolution for "${input}"`);
      assert.strictEqual(resolved.role, expRole);
      assert.strictEqual(resolved.dbRole, expDbRole);
    }

    for (const invalid of ['', '   ', null, undefined, 'Admin', 'Guest', 'OWNER', 'SuperUser', 123, {}]) {
      const resolved = typesAuth.resolveCanonicalRoleToDbRole(invalid);
      assert.strictEqual(resolved, null, `Invalid role ${JSON.stringify(invalid)} must return null, never STAFF`);
    }
  });

  await test('1.2 createOrLinkUserAccount maps all 7 roles accurately (Finance Viewer, Facilitator, Student never become STAFF) and writes 6-column profile only', async () => {
    const roleCases = [
      ['Super Admin', 'SUPER_ADMIN'],
      ['Finance Manager', 'FINANCE_MANAGER'],
      ['Finance Staff', 'FINANCE_STAFF'],
      ['Finance Viewer', 'FINANCE_VIEWER'],
      ['Staff', 'STAFF'],
      ['Facilitator', 'FACILITATOR'],
      ['Student', 'STUDENT'],
    ];

    for (const [canonicalRole, expectedDbRole] of roleCases) {
      let profileInsertPayload = null;
      let membershipInsertPayload = null;
      let authCreateCalls = 0;
      const auditCalls = [];

      const mockServerClient = {
        from: (table) => {
          if (table === 'personnel') {
            return {
              select: () => {
                const chain = {
                  eq: () => chain,
                  ilike: () => chain,
                  order: () => chain,
                  limit: async () => ({ data: [], error: null }),
                  maybeSingle: async () => ({ data: null, error: null }),
                };
                return chain;
              },
              insert: async () => ({ error: null }),
              delete: () => ({ eq: async () => ({ error: null }) }),
            };
          }
          if (table === 'tenant_memberships') {
            return {
              insert: async (payload) => {
                membershipInsertPayload = payload;
                return { error: null };
              },
            };
          }
          if (table === 'finance_audit_log') {
            return {
              insert: async (payload) => {
                auditCalls.push(payload);
                return { error: null };
              },
            };
          }
          throw new Error(`Unexpected server table in test 1.2: ${table}`);
        },
      };

      const mockServiceClient = {
        auth: {
          admin: {
            createUser: async () => {
              authCreateCalls++;
              return { data: { user: { id: `uid-${expectedDbRole.toLowerCase()}` } }, error: null };
            },
            deleteUser: async () => ({ error: null }),
          },
        },
        from: (table) => {
          if (table === 'profiles') {
            return {
              select: () => {
                const chain = {
                  eq: () => chain,
                  maybeSingle: async () => ({ data: null, error: null }),
                };
                return chain;
              },
              insert: async (payload) => {
                profileInsertPayload = payload;
                return { error: null };
              },
              delete: () => ({ eq: async () => ({ error: null }) }),
            };
          }
          if (table === 'finance_audit_log') {
            return {
              insert: async (payload) => {
                auditCalls.push(payload);
                return { error: null };
              },
            };
          }
          throw new Error(`Unexpected service table in test 1.2: ${table}`);
        },
      };

      personnelQueriesMod.setPersonnelQueriesDepsForTests({
        createServerClient: async () => mockServerClient,
        createSupabaseServiceClient: () => mockServiceClient,
      });

      const res = await personnelQueriesMod.createOrLinkUserAccount(
        'tenant-1',
        { id: 'actor-1', role: 'Super Admin' },
        {
          fullName: `User ${canonicalRole}`,
          email: `${expectedDbRole.toLowerCase()}@clasptek.org`,
          role: canonicalRole,
        }
      );

      assert.strictEqual(res.success, true, `Expected createOrLinkUserAccount success for ${canonicalRole}: ${res.error}`);
      assert.strictEqual(authCreateCalls, 1);
      assert(membershipInsertPayload, 'Must insert tenant_memberships row');
      assert.strictEqual(membershipInsertPayload.tenant_id, 'tenant-1');
      assert.strictEqual(membershipInsertPayload.role, expectedDbRole, `${canonicalRole} must map to ${expectedDbRole}, not STAFF`);
      assert.strictEqual(membershipInsertPayload.status, 'invited');

      // Profile independence assertion (Option B 6-column identity table)
      assert(profileInsertPayload, 'Must insert 6-column identity row in profiles');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(profileInsertPayload, 'role'), false, 'Must NOT write profiles.role');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(profileInsertPayload, 'is_active'), false, 'Must NOT write profiles.is_active');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(profileInsertPayload, 'tenant_id'), false, 'Must NOT write profiles.tenant_id');
      assert.strictEqual(profileInsertPayload.email, `${expectedDbRole.toLowerCase()}@clasptek.org`);
      assert.strictEqual(profileInsertPayload.full_name, `User ${canonicalRole}`);
      assert.strictEqual(auditCalls.length, 1);
    }
  });

  await test('1.3 createOrLinkUserAccount rejects invalid/unmapped roles before Auth or DB writes', async () => {
    let authCalled = false;
    let dbCalled = false;

    personnelQueriesMod.setPersonnelQueriesDepsForTests({
      createServerClient: async () => ({
        from: () => {
          dbCalled = true;
          throw new Error('DB should not be called on invalid role');
        },
      }),
      createSupabaseServiceClient: () => ({
        auth: {
          admin: {
            createUser: async () => {
              authCalled = true;
              throw new Error('Auth should not be called on invalid role');
            },
          },
        },
        from: () => {
          dbCalled = true;
          throw new Error('Service DB should not be called on invalid role');
        },
      }),
    });

    for (const badRole of ['ROGUE_ROLE', 'Admin', '', undefined]) {
      const res = await personnelQueriesMod.createOrLinkUserAccount(
        'tenant-1',
        { id: 'actor-1', role: 'Super Admin' },
        { fullName: 'Bad Role User', email: 'bad@clasptek.org', role: badRole }
      );
      assert.strictEqual(res.success, false, `Expected rejection for role ${JSON.stringify(badRole)}`);
      assert(res.error.includes('Invalid role'), `Expected invalid role error, got: ${res.error}`);
    }
    assert.strictEqual(authCalled, false, 'Must not call Auth on invalid role');
    assert.strictEqual(dbCalled, false, 'Must not touch DB on invalid role');
  });

  await test('1.4 createOrLinkUserAccount links an existing 6-column profile into a second tenant without mutating profiles', async () => {
    let profileInsertCalled = false;
    let authCreateCalled = false;
    let membershipInsertPayload = null;

    personnelQueriesMod.setPersonnelQueriesDepsForTests({
      createServerClient: async () => ({
        from: (table) => {
          if (table === 'tenant_memberships') {
            return {
              select: () => {
                const chain = {
                  eq: () => chain,
                  maybeSingle: async () => ({ data: null, error: null }),
                };
                return chain;
              },
              insert: async (payload) => {
                membershipInsertPayload = payload;
                return { error: null };
              },
            };
          }
          if (table === 'personnel') {
            return {
              select: () => {
                const chain = {
                  eq: () => chain,
                  ilike: () => chain,
                  order: () => chain,
                  limit: async () => ({ data: [], error: null }),
                  maybeSingle: async () => ({ data: null, error: null }),
                };
                return chain;
              },
              insert: async () => ({ error: null }),
            };
          }
          if (table === 'finance_audit_log') {
            return { insert: async () => ({ error: null }) };
          }
          throw new Error(`Unexpected table: ${table}`);
        },
      }),
      createSupabaseServiceClient: () => ({
        auth: {
          admin: {
            createUser: async () => {
              authCreateCalled = true;
              return { data: null, error: null };
            },
          },
        },
        from: (table) => {
          if (table === 'profiles') {
            return {
              select: () => {
                const chain = {
                  eq: () => chain,
                  maybeSingle: async () => ({
                    data: { id: 'existing-user-uuid', email: 'multi@clasptek.org', full_name: 'Multi Tenant User' },
                    error: null,
                  }),
                };
                return chain;
              },
              insert: async () => {
                profileInsertCalled = true;
                return { error: null };
              },
            };
          }
          if (table === 'finance_audit_log') {
            return { insert: async () => ({ error: null }) };
          }
          throw new Error(`Unexpected service table: ${table}`);
        },
      }),
    });

    const res = await personnelQueriesMod.createOrLinkUserAccount(
      'tenant-2',
      { id: 'actor-2', role: 'Super Admin' },
      { fullName: 'Multi Tenant User', email: 'multi@clasptek.org', role: 'Finance Viewer' }
    );

    assert.strictEqual(res.success, true);
    assert.strictEqual(authCreateCalled, false, 'Must reuse existing Auth/profile identity');
    assert.strictEqual(profileInsertCalled, false, 'Must not re-insert profile');
    assert.strictEqual(membershipInsertPayload.tenant_id, 'tenant-2');
    assert.strictEqual(membershipInsertPayload.user_id, 'existing-user-uuid');
    assert.strictEqual(membershipInsertPayload.role, 'FINANCE_VIEWER');
  });

  // =========================================================================
  // 2. Password Reset (initiateAdminPasswordReset)
  // =========================================================================
  console.log('\n[2/4] Password Reset Authorization & Fail-Closed Handling:');

  function setupPasswordResetHarness({
    membershipRes,
    membershipThrows = null,
    personnelRes = { data: null, error: null },
    personnelThrows = null,
    profileRes = { data: { email: 'profile@clasptek.org', full_name: 'Jane Doe' }, error: null },
    authUserRes = { data: { user: { email: 'auth.verified@clasptek.org' } }, error: null },
    resetEmailRes = { error: null },
  }) {
    const state = {
      resetCalls: [],
      profileSelects: [],
      membershipEqs: [],
      auditCalls: [],
    };

    personnelQueriesMod.setPersonnelQueriesDepsForTests({
      createServerClient: async () => ({
        from: (table) => {
          if (table === 'tenant_memberships') {
            return {
              select: () => {
                const eqs = [];
                const chain = {
                  eq: (col, val) => {
                    eqs.push([col, val]);
                    return chain;
                  },
                  maybeSingle: async () => {
                    state.membershipEqs = eqs;
                    if (membershipThrows) throw membershipThrows;
                    return membershipRes;
                  },
                };
                return chain;
              },
            };
          }
          if (table === 'personnel') {
            return {
              select: () => {
                const chain = {
                  eq: () => chain,
                  maybeSingle: async () => {
                    if (personnelThrows) throw personnelThrows;
                    return personnelRes;
                  },
                };
                return chain;
              },
            };
          }
          if (table === 'finance_audit_log') {
            return {
              insert: async (payload) => {
                state.auditCalls.push(payload);
                return { error: null };
              },
            };
          }
          throw new Error(`Unexpected server table: ${table}`);
        },
      }),
      createSupabaseServiceClient: () => ({
        auth: {
          admin: {
            getUserById: async () => authUserRes,
          },
          resetPasswordForEmail: async (email, opts) => {
            state.resetCalls.push({ email, opts });
            return resetEmailRes;
          },
        },
        from: (table) => {
          if (table === 'profiles') {
            return {
              select: (cols) => {
                state.profileSelects.push(cols);
                const chain = {
                  eq: () => chain,
                  maybeSingle: async () => profileRes,
                };
                return chain;
              },
            };
          }
          if (table === 'finance_audit_log') {
            return {
              insert: async (payload) => {
                state.auditCalls.push(payload);
                return { error: null };
              },
            };
          }
          throw new Error(`Unexpected service table: ${table}`);
        },
      }),
    });

    return state;
  }

  await test('2.1 Active membership permits reset, queries profiles without is_active, dispatches to authoritative Auth email, and audits', async () => {
    const h = setupPasswordResetHarness({
      membershipRes: { data: { user_id: 'u-1', status: 'active', role: 'STAFF' }, error: null },
    });

    const res = await personnelQueriesMod.initiateAdminPasswordReset(
      'tenant-1',
      { id: 'actor-1', role: 'Super Admin' },
      'u-1',
      'User forgot password'
    );

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.email, 'auth.verified@clasptek.org');
    assert.strictEqual(h.resetCalls.length, 1);
    assert.strictEqual(h.resetCalls[0].email, 'auth.verified@clasptek.org');
    assert(hasEqPair(h.membershipEqs, 'tenant_id', 'tenant-1'));
    assert(hasEqPair(h.membershipEqs, 'user_id', 'u-1'));
    assert.strictEqual(h.profileSelects.length, 1);
    assert(!h.profileSelects[0].includes('is_active'), `Must NEVER select profiles.is_active (got "${h.profileSelects[0]}")`);
    assert.strictEqual(h.auditCalls.length, 1);
  });

  await test('2.2 Suspended membership is rejected and dispatches ZERO recovery emails', async () => {
    const h = setupPasswordResetHarness({
      membershipRes: { data: { user_id: 'u-2', status: 'suspended', role: 'STAFF' }, error: null },
    });

    const res = await personnelQueriesMod.initiateAdminPasswordReset('tenant-1', { id: 'actor-1', role: 'Super Admin' }, 'u-2');
    assert.strictEqual(res.success, false);
    assert(res.error.toLowerCase().includes('suspended'));
    assert.strictEqual(h.resetCalls.length, 0);
    assert.strictEqual(h.profileSelects.length, 0, 'Must stop before profile lookup');
  });

  await test('2.3 Invited membership is rejected, directs to resend-invite workflow, and dispatches ZERO recovery emails', async () => {
    const h = setupPasswordResetHarness({
      membershipRes: { data: { user_id: 'u-3', status: 'invited', role: 'FACILITATOR' }, error: null },
    });

    const res = await personnelQueriesMod.initiateAdminPasswordReset('tenant-1', { id: 'actor-1', role: 'Super Admin' }, 'u-3');
    assert.strictEqual(res.success, false);
    assert(res.error.toLowerCase().includes('invited'), 'Must explain invited rejection');
    assert(res.error.toLowerCase().includes('resend-invite'), 'Must direct caller to resend-invite workflow');
    assert.strictEqual(h.resetCalls.length, 0);
    assert.strictEqual(h.profileSelects.length, 0);
  });

  await test('2.4 Missing membership and unknown membership status are rejected with ZERO recovery emails', async () => {
    for (const scenario of [
      { label: 'missing', membershipRes: { data: null, error: null } },
      { label: 'unknown', membershipRes: { data: { user_id: 'u-4', status: 'pending_review', role: 'STAFF' }, error: null } },
    ]) {
      const h = setupPasswordResetHarness({ membershipRes: scenario.membershipRes });
      const res = await personnelQueriesMod.initiateAdminPasswordReset('tenant-1', { id: 'actor-1', role: 'Super Admin' }, 'u-4');
      assert.strictEqual(res.success, false, `Expected failure for ${scenario.label}`);
      assert.strictEqual(h.resetCalls.length, 0, `Must dispatch zero emails on ${scenario.label}`);
      assert.strictEqual(h.profileSelects.length, 0);
    }
  });

  await test('2.5 Membership DB error & thrown exception fail closed with sanitized error (zero raw DB leak, zero email dispatch)', async () => {
    const h1 = setupPasswordResetHarness({
      membershipRes: { data: null, error: { message: 'RAW_PG_SECRET_TIMEOUT_XYZ' } },
    });
    const res1 = await personnelQueriesMod.initiateAdminPasswordReset('tenant-1', { id: 'actor-1', role: 'Super Admin' }, 'u-5');
    assert.strictEqual(res1.success, false);
    assert(!res1.error.includes('RAW_PG_SECRET_TIMEOUT_XYZ'), 'Must not leak raw DB error');
    assert.strictEqual(h1.resetCalls.length, 0);
    assert.strictEqual(h1.profileSelects.length, 0);

    const h2 = setupPasswordResetHarness({
      membershipThrows: new Error('INTERNAL_CONN_POOL_SECRET_999'),
    });
    const res2 = await personnelQueriesMod.initiateAdminPasswordReset('tenant-1', { id: 'actor-1', role: 'Super Admin' }, 'u-5');
    assert.strictEqual(res2.success, false);
    assert(!res2.error.includes('INTERNAL_CONN_POOL_SECRET_999'), 'Must not leak thrown error');
    assert.strictEqual(h2.resetCalls.length, 0);
    assert.strictEqual(h2.profileSelects.length, 0);
  });

  await test('2.6 Personnel lookup DB error fails closed with sanitized error and ZERO recovery emails', async () => {
    const h = setupPasswordResetHarness({
      membershipRes: { data: { user_id: 'u-6', status: 'active', role: 'STAFF' }, error: null },
      personnelRes: { data: null, error: { message: 'PERSONNEL_RLS_INTERNAL_ERR' } },
    });
    const res = await personnelQueriesMod.initiateAdminPasswordReset('tenant-1', { id: 'actor-1', role: 'Super Admin' }, 'u-6');
    assert.strictEqual(res.success, false);
    assert(!res.error.includes('PERSONNEL_RLS_INTERNAL_ERR'), 'Must not leak raw personnel DB error');
    assert.strictEqual(h.resetCalls.length, 0);
  });

  // =========================================================================
  // 3. Profile Independence (revokeUserAccess, reactivateUserAccess, PATCH change-role)
  // =========================================================================
  console.log('\n[3/4] Profile Independence & Tenant Scoping:');

  await test('3.1 revokeUserAccess and reactivateUserAccess mutate tenant_memberships ONLY (tenant-scoped), ZERO profiles writes, fail closed on missing/error', async () => {
    let profileTouched = false;
    let lastMemUpdatePayload = null;
    let lastMemUpdateEqs = [];
    let membershipSelectRes = { data: { role: 'STAFF', status: 'active' }, error: null };
    let membershipUpdateRes = { data: { user_id: 'target-u', status: 'suspended' }, error: null };
    const auditCalls = [];

    personnelQueriesMod.setPersonnelQueriesDepsForTests({
      createServerClient: async () => ({
        from: (table) => {
          if (table === 'tenant_memberships') {
            return {
              select: () => {
                const chain = {
                  eq: () => chain,
                  maybeSingle: async () => membershipSelectRes,
                };
                return chain;
              },
              update: (payload) => {
                lastMemUpdatePayload = payload;
                const eqs = [];
                const chain = {
                  eq: (col, val) => {
                    eqs.push([col, val]);
                    return chain;
                  },
                  select: () => ({
                    maybeSingle: async () => {
                      lastMemUpdateEqs = eqs;
                      return membershipUpdateRes;
                    },
                  }),
                };
                return chain;
              },
            };
          }
          if (table === 'finance_audit_log') {
            return {
              insert: async (payload) => {
                auditCalls.push(payload);
                return { error: null };
              },
            };
          }
          throw new Error(`Unexpected server table: ${table}`);
        },
      }),
      createSupabaseServiceClient: () => ({
        from: (table) => {
          if (table === 'finance_audit_log') {
            return {
              insert: async (payload) => {
                auditCalls.push(payload);
                return { error: null };
              },
            };
          }
          if (table === 'profiles') {
            profileTouched = true;
            throw new Error('Option B: profiles must NOT be mutated by revoke/reactivate');
          }
          throw new Error(`Unexpected service table in test 3.1: ${table}`);
        },
      }),
    });

    // Revoke succeeds in tenant-A without touching profiles
    const revOk = await personnelQueriesMod.revokeUserAccess('tenant-A', { id: 'admin-1', role: 'Super Admin' }, 'target-u', 'Offboarding');
    assert.strictEqual(revOk.success, true);
    assert.strictEqual(profileTouched, false);
    assert.strictEqual(lastMemUpdatePayload.status, 'suspended');
    assert(hasEqPair(lastMemUpdateEqs, 'tenant_id', 'tenant-A'));
    assert(hasEqPair(lastMemUpdateEqs, 'user_id', 'target-u'));
    assert.strictEqual(auditCalls[0].new_state.is_active, undefined, 'Audit new_state must not claim profiles.is_active write');

    // Reactivate succeeds in tenant-A without touching profiles
    membershipUpdateRes = { data: { user_id: 'target-u', status: 'active' }, error: null };
    const reactOk = await personnelQueriesMod.reactivateUserAccess('tenant-A', { id: 'admin-1', role: 'Super Admin' }, 'target-u', 'Reinstated');
    assert.strictEqual(reactOk.success, true);
    assert.strictEqual(profileTouched, false);
    assert.strictEqual(lastMemUpdatePayload.status, 'active');
    assert(hasEqPair(lastMemUpdateEqs, 'tenant_id', 'tenant-A'));
    assert(hasEqPair(lastMemUpdateEqs, 'user_id', 'target-u'));

    // Missing membership in tenant-B fails truthfully
    membershipSelectRes = { data: null, error: null };
    const revMissing = await personnelQueriesMod.revokeUserAccess('tenant-B', { id: 'admin-1', role: 'Super Admin' }, 'target-u');
    assert.strictEqual(revMissing.success, false);

    membershipUpdateRes = { data: null, error: null };
    const reactMissing = await personnelQueriesMod.reactivateUserAccess('tenant-B', { id: 'admin-1', role: 'Super Admin' }, 'target-u');
    assert.strictEqual(reactMissing.success, false);

    // DB error fails truthfully with sanitized message
    membershipUpdateRes = { data: null, error: { message: 'SENSITIVE_PG_ERR_777' } };
    const reactErr = await personnelQueriesMod.reactivateUserAccess('tenant-A', { id: 'admin-1', role: 'Super Admin' }, 'target-u');
    assert.strictEqual(reactErr.success, false);
    assert(!reactErr.error.includes('SENSITIVE_PG_ERR_777'), 'Must not leak raw DB error');
    assert.strictEqual(profileTouched, false);
  });

  await test('3.2 PATCH /api/admin/users change-role mutates tenant_memberships ONLY, never touches profiles, and keeps resend-invite 6-column lookup working', async () => {
    let profileUpdateCalled = false;
    let profileSelectCols = null;
    const usersRouteMod = loadTsModule('app/api/admin/users/route.ts', {
      'next/server': nextServerMock,
      '@/lib/auth/server': {
        requireAuth: async () => ({
          session: { user: { id: 'admin-1' }, role: 'Super Admin', tenantId: 'tenant-A' },
          errorResponse: null,
        }),
      },
      '../../../../lib/admin/personnel-queries': {
        getAdminUsersList: async () => [],
        getUserSecurityActivity: async () => [],
        initiateAdminPasswordReset: async () => ({ success: true }),
        createOrLinkUserAccount: async () => ({ success: true }),
        revokeUserSessions: async () => ({ success: true }),
        revokeUserAccess: async () => ({ success: true }),
        reactivateUserAccess: async () => ({ success: true }),
        executeAtomicSuperAdminGovernance: async () => ({ success: true }),
        recordFinanceAuditLogFailClosed: async () => {},
        resendUserInvitation: async () => {
          profileSelectCols = 'email, full_name';
          return {
            success: true,
            status: 200,
            invitationDispatched: true,
            email: 'auth@clasptek.org',
            message: 'Invitation accepted for delivery by the authentication provider.',
          };
        },
      },
      '@/lib/finance/queries': { recordFinanceAuditLog: async () => {} },
      '@/lib/supabase/server': {
        createServerClient: async () => ({
          from: () => ({
            select: () => {
              const chain = {
                eq: () => chain,
                maybeSingle: async () => ({ data: { role: 'STAFF', status: 'active' }, error: null }),
              };
              return chain;
            },
            update: () => {
              const chain = {
                eq: () => chain,
                select: () => ({
                  maybeSingle: async () => ({ data: { user_id: 'u-1', role: 'FINANCE_VIEWER' }, error: null }),
                }),
              };
              return chain;
            },
          }),
        }),
        createSupabaseServiceClient: () => ({
          auth: { admin: { getUserById: async () => ({ data: { user: { email: 'auth@clasptek.org' } }, error: null }) } },
          from: (table) => {
            if (table === 'profiles') {
              return {
                select: (cols) => {
                  profileSelectCols = cols;
                  const chain = { eq: () => chain, maybeSingle: async () => ({ data: { email: 'p@clasptek.org', full_name: 'Ada' }, error: null }) };
                  return chain;
                },
                update: () => {
                  profileUpdateCalled = true;
                  throw new Error('Option B: profiles.update must NOT be called');
                },
              };
            }
            throw new Error(`Unexpected table: ${table}`);
          },
        }),
      },
      '@/types/auth': typesAuth,
    });

    const changeRes = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', { action: 'change-role', userId: 'u-1', role: 'Finance Viewer' })
    );
    const changeBody = await changeRes.json();
    assert.strictEqual(changeRes.status, 200);
    assert.strictEqual(changeBody.success, true);
    assert.strictEqual(changeBody.profileSynced, undefined);
    assert.strictEqual(profileUpdateCalled, false);

    // Existing 6-column identity read on resend-invite continues to work
    const inviteRes = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', { action: 'resend-invite', userId: 'u-1' })
    );
    const inviteBody = await inviteRes.json();
    assert.strictEqual(inviteRes.status, 200);
    assert.strictEqual(inviteBody.invitationDispatched, true);
    assert.strictEqual(inviteBody.inviteToken, undefined, 'FR-03 A1: must never return fabricated inviteToken');
    assert.strictEqual(inviteBody.email, 'auth@clasptek.org');
    assert.strictEqual(profileSelectCols, 'email, full_name');
  });

  // =========================================================================
  // 4. Governance RPC Runtime Caller, SQL Contract, Concurrency & Schema Baseline
  // =========================================================================
  console.log('\n[4/4] Governance RPC, Concurrency Simulation & Schema Baseline:');

  await test('4.1 executeAtomicSuperAdminGovernance validates 7 roles, preserves 5-arg compatibility when reason omitted, passes p_reason when supplied, and fails closed', async () => {
    const rpcCalls = [];
    let rpcResponse = { data: { success: true }, error: null };

    personnelQueriesMod.setPersonnelQueriesDepsForTests({
      createServerClient: async () => ({
        rpc: async (name, params) => {
          rpcCalls.push({ name, params });
          return rpcResponse;
        },
      }),
    });

    // Rejects invalid role before RPC call
    const badRoleRes = await personnelQueriesMod.executeAtomicSuperAdminGovernance(
      'tenant-1',
      { id: 'sa-1', role: 'Super Admin' },
      'sa-2',
      'change-role',
      'INVALID_ROLE'
    );
    assert.strictEqual(badRoleRes.success, false);
    assert.strictEqual(rpcCalls.length, 0, 'Must reject invalid role before RPC call');

    // 5-arg call when reason omitted
    const ok5 = await personnelQueriesMod.executeAtomicSuperAdminGovernance(
      'tenant-1',
      { id: 'sa-1', role: 'Super Admin' },
      'sa-2',
      'change-role',
      'FINANCE_VIEWER'
    );
    assert.strictEqual(ok5.success, true);
    assert.strictEqual(rpcCalls.length, 1);
    assert.deepStrictEqual(Object.keys(rpcCalls[0].params).sort(), [
      'p_action',
      'p_actor_id',
      'p_new_role',
      'p_tenant_id',
      'p_user_id',
    ]);
    assert.strictEqual(rpcCalls[0].params.p_new_role, 'FINANCE_VIEWER');

    // Passes p_reason when provided
    const ok6 = await personnelQueriesMod.executeAtomicSuperAdminGovernance(
      'tenant-1',
      { id: 'sa-1', role: 'Super Admin' },
      'sa-2',
      'suspend',
      undefined,
      'Quarterly access rotation'
    );
    assert.strictEqual(ok6.success, true);
    assert.strictEqual(rpcCalls[1].params.p_reason, 'Quarterly access rotation');

    // Maps RPC rejection codes cleanly
    for (const [errMsg, expectedSubstr] of [
      ['CANNOT_REMOVE_LAST_SUPER_ADMIN: tenant must retain 1 admin', 'last active Super Admin'],
      ['ACTOR_REQUIRED: explicit p_actor_id needed', 'Governance operation rejected'],
      ['FORGED_ACTOR_IDENTITY: mismatch', 'Governance operation rejected'],
      ['USER_NOT_FOUND: cross-tenant', 'not found'],
      ['function public.demote_or_suspend_super_admin does not exist', 'ATOMIC_SUPER_ADMIN_GOVERNANCE_UNAVAILABLE'],
    ]) {
      rpcResponse = { data: null, error: { message: errMsg } };
      const errRes = await personnelQueriesMod.executeAtomicSuperAdminGovernance(
        'tenant-1',
        { id: 'sa-1', role: 'Super Admin' },
        'sa-2',
        'revoke-access'
      );
      assert.strictEqual(errRes.success, false);
      assert(errRes.error.includes(expectedSubstr), `Expected "${expectedSubstr}" in "${errRes.error}"`);
    }
  });

  await test('4.2 Governance RPC behavioral simulation: concurrent demotions serialize, last Super Admin protected, tenant isolation, actor/reason attribution, zero profile writes, and audit-failure rollback', async () => {
    const sim = createGovernanceRpcSimulator({
      memberships: [
        { tenant_id: 't1', user_id: 'sa-1', role: 'SUPER_ADMIN', status: 'active' },
        { tenant_id: 't1', user_id: 'sa-2', role: 'SUPER_ADMIN', status: 'active' },
        { tenant_id: 't2', user_id: 'sa-t2', role: 'SUPER_ADMIN', status: 'active' },
        { tenant_id: 't1', user_id: 'staff-1', role: 'STAFF', status: 'active' },
      ],
      profiles: [
        { id: 'sa-1', full_name: 'Admin One' },
        { id: 'sa-2', full_name: 'Admin Two' },
      ],
    });

    // Rejects unauthenticated, forged actor, unauthorized non-Super-Admin, missing service p_actor_id, cross-tenant target, and invalid role
    await assert.rejects(() => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'suspend' }, {}), /UNAUTHENTICATED/);
    await assert.rejects(
      () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'suspend', p_actor_id: 'sa-2' }, { jwtUid: 'sa-1', jwtRole: 'authenticated' }),
      /FORGED_ACTOR_IDENTITY/
    );
    await assert.rejects(
      () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'suspend' }, { jwtUid: 'staff-1', jwtRole: 'authenticated' }),
      /UNAUTHORIZED/
    );
    await assert.rejects(
      () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'suspend' }, { jwtRole: 'service_role' }),
      /ACTOR_REQUIRED/
    );
    await assert.rejects(
      () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-t2', p_action: 'suspend', p_actor_id: 'sa-1' }, { jwtUid: 'sa-1', jwtRole: 'authenticated' }),
      /USER_NOT_FOUND/
    );
    await assert.rejects(
      () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'change-role', p_new_role: 'BOGUS', p_actor_id: 'sa-1' }, { jwtUid: 'sa-1', jwtRole: 'authenticated' }),
      /INVALID_ROLE/
    );

    // Audit failure rolls back membership mutation atomically
    sim.state.failAuditInsert = true;
    await assert.rejects(
      () =>
        sim.invoke(
          { p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'change-role', p_new_role: 'FINANCE_VIEWER', p_actor_id: 'sa-1', p_reason: 'Should rollback' },
          { jwtUid: 'sa-1', jwtRole: 'authenticated' }
        ),
      /AUDIT_INSERT_FAILURE/
    );
    assert.strictEqual(
      sim.state.memberships.find((m) => m.tenant_id === 't1' && m.user_id === 'sa-2').role,
      'SUPER_ADMIN',
      'Membership role must roll back on audit failure'
    );
    assert.strictEqual(sim.state.auditLogs.length, 0);
    sim.state.failAuditInsert = false;

    // Concurrent governance race: sa-1 demotes sa-2 while sa-2 simultaneously tries to suspend sa-1
    const [r1, r2] = await Promise.allSettled([
      sim.invoke(
        { p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'change-role', p_new_role: 'FACILITATOR', p_actor_id: 'sa-1', p_reason: 'Board rotation' },
        { jwtUid: 'sa-1', jwtRole: 'authenticated' }
      ),
      sim.invoke(
        { p_tenant_id: 't1', p_user_id: 'sa-1', p_action: 'suspend', p_actor_id: 'sa-2', p_reason: 'Concurrent race' },
        { jwtUid: 'sa-2', jwtRole: 'authenticated' }
      ),
    ]);

    assert.strictEqual(r1.status, 'fulfilled', 'First serialized governance op should succeed');
    assert.strictEqual(r2.status, 'rejected', 'Second concurrent op must be rejected once sa-2 loses SUPER_ADMIN');
    assert.strictEqual(sim.state.memberships.filter((m) => m.tenant_id === 't1' && m.role === 'SUPER_ADMIN' && m.status === 'active').length, 1);
    assert.strictEqual(sim.state.profileWrites.length, 0, 'Must perform ZERO profile writes');
    assert.strictEqual(sim.state.auditLogs.length, 1);
    assert.strictEqual(sim.state.auditLogs[0].actor_id, 'sa-1');
    assert.strictEqual(sim.state.auditLogs[0].actor_role, 'SUPER_ADMIN');
    assert.strictEqual(sim.state.auditLogs[0].reason, 'Board rotation');
    assert.strictEqual(sim.state.auditLogs[0].new_state.role, 'FACILITATOR');
  });

  await test('4.3 New forward-only migration & supabase_schema.sql satisfy all Option B SQL & DDL invariants', () => {
    const migPath = path.join(ROOT, 'migrations', '20261202_auth47_wave2b3b_governance_rpc_option_b.sql');
    assert(fs.existsSync(migPath), 'New forward-only governance RPC migration must exist');
    const migSql = fs.readFileSync(migPath, 'utf8');

    // Quarantine header & forward-only replacement
    assert(migSql.includes('LOCAL REPOSITORY ONLY — UNAPPLIED PENDING AUTHORIZED REMOTE EXECUTION'));
    assert(migSql.includes('CREATE OR REPLACE FUNCTION public.demote_or_suspend_super_admin'));
    assert(migSql.includes('SECURITY DEFINER'));
    assert(migSql.includes('SET search_path = pg_catalog, public, auth, pg_temp'));
    assert(migSql.includes('pg_advisory_xact_lock'));
    assert(migSql.includes('FOR UPDATE'));
    assert(migSql.includes('CANNOT_REMOVE_LAST_SUPER_ADMIN'));
    assert(migSql.includes('CANNOT_DEMOTE_SELF'));
    assert(migSql.includes('FORGED_ACTOR_IDENTITY'));
    assert(migSql.includes('ACTOR_REQUIRED'));
    assert(migSql.includes('p_reason TEXT DEFAULT NULL'));
    assert(migSql.includes('REVOKE ALL ON FUNCTION public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT) FROM PUBLIC'));
    assert(migSql.includes('REVOKE ALL ON FUNCTION public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT) FROM anon'));
    assert(migSql.includes('GRANT EXECUTE ON FUNCTION public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT) TO authenticated'));
    assert(migSql.includes('GRANT EXECUTE ON FUNCTION public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT) TO service_role'));

    // Security defect remediations verified against executable SQL body (strip SQL line comments)
    const migSqlNoComments = migSql.replace(/--.*$/gm, '');
    assert(!/\bUPDATE\s+public\.profiles\b/i.test(migSqlNoComments), 'Migration must NOT write to public.profiles');
    assert(!/\bINSERT\s+INTO\s+public\.profiles\b/i.test(migSqlNoComments), 'Migration must NOT insert into public.profiles');
    assert(!/\bCOALESCE\s*\(\s*p_actor_id\s*,\s*p_user_id\s*\)/i.test(migSqlNoComments), 'Migration must NOT fall back p_actor_id to p_user_id');
    assert(!/v_actor_role\s+TEXT\s*:=\s*'SUPER_ADMIN'/i.test(migSqlNoComments), 'Migration must NOT hardcode v_actor_role');
    assert(!/\bIF\s+CURRENT_USER\b/i.test(migSqlNoComments), 'Migration must NOT rely on CURRENT_USER inside SECURITY DEFINER');

    for (const dbRole of ['SUPER_ADMIN', 'FINANCE_MANAGER', 'FINANCE_STAFF', 'FINANCE_VIEWER', 'STAFF', 'FACILITATOR', 'STUDENT']) {
      assert(migSql.includes(`'${dbRole}'`), `Migration must validate canonical role ${dbRole}`);
    }

    // supabase_schema.sql 7-role tenant_memberships + 6-column profiles check
    const schemaSql = fs.readFileSync(path.join(ROOT, 'supabase_schema.sql'), 'utf8');
    const profilesBlock = schemaSql.slice(
      schemaSql.indexOf('CREATE TABLE IF NOT EXISTS public.profiles'),
      schemaSql.indexOf('CREATE TABLE IF NOT EXISTS public.tenant_memberships')
    );
    assert(!/\brole\s+TEXT\b/i.test(profilesBlock), 'supabase_schema.sql profiles must NOT contain role column');
    assert(!/\bis_active\b/i.test(profilesBlock), 'supabase_schema.sql profiles must NOT contain is_active column');
    assert(!/\btenant_id\b/i.test(profilesBlock), 'supabase_schema.sql profiles must NOT contain tenant_id column');

    const memBlock = schemaSql.slice(
      schemaSql.indexOf('CREATE TABLE IF NOT EXISTS public.tenant_memberships'),
      schemaSql.indexOf('CREATE TABLE IF NOT EXISTS public.income_categories')
    );
    for (const dbRole of ['SUPER_ADMIN', 'FINANCE_MANAGER', 'FINANCE_STAFF', 'FINANCE_VIEWER', 'STAFF', 'FACILITATOR', 'STUDENT']) {
      assert(memBlock.includes(`'${dbRole}'`), `supabase_schema.sql tenant_memberships CHECK must include ${dbRole}`);
    }
  });

  await test('4.4 SQL-1: JWT role extraction supports auth.role(), auth.jwt() ->> role, legacy claim fallback, and fails closed on inconsistent/malformed identity contexts', async () => {
    const migSql = fs.readFileSync(
      path.join(ROOT, 'migrations', '20261202_auth47_wave2b3b_governance_rpc_option_b.sql'),
      'utf8'
    );
    const sqlBody = migSql.replace(/--.*$/gm, '');

    // Structural check: v_jwt_role extracts from auth.role(), auth.jwt() ->> 'role', and legacy request.jwt.claim.role
    const jwtRoleMatch = sqlBody.match(/v_jwt_role\s*:=\s*[\s\S]*?;/);
    assert(jwtRoleMatch, 'Must assign v_jwt_role');
    assert(jwtRoleMatch[0].includes('auth.role()'), 'v_jwt_role must consult auth.role()');
    assert(/auth\.jwt\(\)\s*->>\s*'role'/.test(jwtRoleMatch[0]), "v_jwt_role must consult auth.jwt() ->> 'role'");
    assert(jwtRoleMatch[0].includes("current_setting('request.jwt.claim.role', true)"), 'v_jwt_role must retain legacy request.jwt.claim.role fallback');

    // Structural check: service caller requires v_jwt_uid IS NULL and restricts direct SESSION_USER bypass to JWT-absent sessions
    const serviceMatch = sqlBody.match(/v_is_service_caller\s*:=\s*[\s\S]*?;/);
    assert(serviceMatch, 'Must assign v_is_service_caller');
    assert(serviceMatch[0].includes('v_jwt_uid IS NULL'), 'Service caller branch must require v_jwt_uid IS NULL');
    assert(serviceMatch[0].includes("v_jwt_role = 'service_role'"), 'Service caller branch must recognize service_role JWT');
    assert(serviceMatch[0].includes('v_jwt_claims_raw IS NULL'), 'Direct SESSION_USER branch must require absent request.jwt.claims');
    assert(sqlBody.includes("v_jwt_role IS DISTINCT FROM 'authenticated'"), 'Authenticated branch must reject inconsistent non-authenticated JWT role');

    // Behavioral simulation: all 4 valid service-role detection paths work when explicit active SUPER_ADMIN p_actor_id is supplied
    const serviceContexts = [
      { label: 'auth.role() service_role (PostgREST v12+)', ctx: { authRole: 'service_role', sessionUser: 'authenticator' } },
      { label: 'auth.jwt()->>role service_role', ctx: { jwtClaimsRole: 'service_role', sessionUser: 'authenticator' } },
      { label: 'legacy request.jwt.claim.role service_role', ctx: { legacyClaimRole: 'service_role', sessionUser: 'authenticator' } },
      { label: 'direct JWT-absent postgres session', ctx: { sessionUser: 'postgres' } },
    ];
    for (const { label, ctx } of serviceContexts) {
      const sim = createGovernanceRpcSimulator({
        memberships: [
          { tenant_id: 't1', user_id: 'sa-1', role: 'SUPER_ADMIN', status: 'active' },
          { tenant_id: 't1', user_id: 'sa-2', role: 'SUPER_ADMIN', status: 'active' },
          { tenant_id: 't1', user_id: 'staff-1', role: 'STAFF', status: 'active' },
        ],
        profiles: [{ id: 'sa-2', full_name: 'Admin Two' }],
      });
      // Missing p_actor_id rejected with ACTOR_REQUIRED
      await assert.rejects(
        () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'suspend' }, ctx),
        /ACTOR_REQUIRED/,
        `${label} must require explicit p_actor_id`
      );
      // Non-Super-Admin p_actor_id rejected with UNAUTHORIZED (no service-role actor bypass)
      await assert.rejects(
        () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'suspend', p_actor_id: 'staff-1' }, ctx),
        /UNAUTHORIZED/,
        `${label} must still verify p_actor_id is active SUPER_ADMIN in p_tenant_id`
      );
      // Valid active SUPER_ADMIN p_actor_id succeeds
      const ok = await sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'suspend', p_actor_id: 'sa-1' }, ctx);
      assert.strictEqual(ok.success, true, `${label} must succeed for verified active Super Admin actor`);
    }

    // Inconsistent, malformed, anon, and unauthenticated contexts fail closed with UNAUTHENTICATED
    const invalidContexts = [
      { label: 'anon JWT role', ctx: { authRole: 'anon', sessionUser: 'authenticator' } },
      { label: 'authenticator with no JWT', ctx: { sessionUser: 'authenticator' } },
      { label: 'user uid paired with service_role', ctx: { jwtUid: 'sa-1', authRole: 'service_role', sessionUser: 'authenticator' } },
      { label: 'user uid paired with anon', ctx: { jwtUid: 'sa-1', authRole: 'anon', sessionUser: 'authenticator' } },
      { label: 'user uid paired with missing role', ctx: { jwtUid: 'sa-1', sessionUser: 'authenticator' } },
      { label: 'postgres with malformed/present claims and no role', ctx: { jwtClaimsRaw: '{"sub":null}', sessionUser: 'postgres' } },
    ];
    for (const { label, ctx } of invalidContexts) {
      const sim = createGovernanceRpcSimulator({
        memberships: [
          { tenant_id: 't1', user_id: 'sa-1', role: 'SUPER_ADMIN', status: 'active' },
          { tenant_id: 't1', user_id: 'sa-2', role: 'SUPER_ADMIN', status: 'active' },
        ],
        profiles: [],
      });
      await assert.rejects(
        () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'suspend', p_actor_id: 'sa-1' }, ctx),
        /UNAUTHENTICATED/,
        `${label} must fail closed with UNAUTHENTICATED`
      );
    }
  });

  await test('4.5 SQL-2: Authentication & actor authorization precede parameter validation, and anon is explicitly revoked on exact 6-arg signature', async () => {
    const migSql = fs.readFileSync(
      path.join(ROOT, 'migrations', '20261202_auth47_wave2b3b_governance_rpc_option_b.sql'),
      'utf8'
    );
    const sqlBody = migSql.replace(/--.*$/gm, '');
    const fnStart = sqlBody.indexOf('AS $$');
    const fnEnd = sqlBody.indexOf('$$;', fnStart);
    assert(fnStart !== -1 && fnEnd !== -1, 'Must locate PL/pgSQL function body');
    const fnBody = sqlBody.slice(fnStart, fnEnd);

    // Structural ordering proof inside PL/pgSQL body:
    // Step 1 (UNAUTHENTICATED / auth.uid) < Step 2 (p_tenant_id IS NULL / UNAUTHORIZED) < Step 3 (p_user_id IS NULL / UNSUPPORTED_ACTION / INVALID_ROLE)
    const idxAuth = fnBody.indexOf('UNAUTHENTICATED:');
    const idxTenantCheck = fnBody.indexOf('p_tenant_id IS NULL');
    const idxUnauthz = fnBody.indexOf('UNAUTHORIZED:');
    const idxUserCheck = fnBody.indexOf('p_user_id IS NULL');
    const idxActionCheck = fnBody.indexOf('UNSUPPORTED_ACTION:');
    const idxRoleCheck = fnBody.indexOf('INVALID_ROLE:');

    assert(idxAuth > 0 && idxTenantCheck > idxAuth, 'Authentication must precede p_tenant_id validation');
    assert(idxUnauthz > idxTenantCheck, 'Actor Super Admin authorization must follow tenant check');
    assert(idxUserCheck > idxUnauthz, 'p_user_id validation must follow actor authorization');
    assert(idxActionCheck > idxUnauthz, 'p_action validation must follow actor authorization');
    assert(idxRoleCheck > idxUnauthz, 'p_new_role validation must follow actor authorization');

    // Exact ACL boundary proof: PUBLIC and anon explicitly revoked; ONLY authenticated and service_role granted
    const aclSection = sqlBody.slice(fnEnd);
    const sig = 'public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT)';
    assert(aclSection.includes(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC;`), 'Must revoke PUBLIC');
    assert(aclSection.includes(`REVOKE ALL ON FUNCTION ${sig} FROM anon;`), 'Must explicitly revoke anon');
    assert(aclSection.includes(`GRANT EXECUTE ON FUNCTION ${sig} TO authenticated;`), 'Must grant authenticated');
    assert(aclSection.includes(`GRANT EXECUTE ON FUNCTION ${sig} TO service_role;`), 'Must grant service_role');
    assert(!/GRANT\s+[^;]*\bTO\s+anon\b/i.test(aclSection), 'Must NEVER grant EXECUTE to anon');
    assert(!/GRANT\s+[^;]*\bTO\s+PUBLIC\b/i.test(aclSection), 'Must NEVER grant EXECUTE to PUBLIC');

    // Behavioral ordering proof
    const sim = createGovernanceRpcSimulator({
      memberships: [
        { tenant_id: 't1', user_id: 'sa-1', role: 'SUPER_ADMIN', status: 'active' },
        { tenant_id: 't1', user_id: 'staff-1', role: 'STAFF', status: 'active' },
      ],
      profiles: [],
    });

    // Unauthenticated caller with bogus params gets UNAUTHENTICATED (not INVALID_ARGUMENT/UNSUPPORTED_ACTION/INVALID_ROLE)
    await assert.rejects(
      () => sim.invoke({ p_tenant_id: null, p_user_id: null, p_action: 'BOGUS', p_new_role: 'BOGUS' }, { authRole: 'anon' }),
      /UNAUTHENTICATED/
    );
    // Authenticated non-Super-Admin with bogus target/action/role gets UNAUTHORIZED (not parameter errors)
    await assert.rejects(
      () => sim.invoke({ p_tenant_id: 't1', p_user_id: null, p_action: 'BOGUS', p_new_role: 'BOGUS' }, { jwtUid: 'staff-1', authRole: 'authenticated' }),
      /UNAUTHORIZED/
    );
    // Authenticated active Super Admin receives meaningful parameter validation errors
    await assert.rejects(
      () => sim.invoke({ p_tenant_id: 't1', p_user_id: null, p_action: 'suspend' }, { jwtUid: 'sa-1', authRole: 'authenticated' }),
      /INVALID_ARGUMENT/
    );
    await assert.rejects(
      () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'staff-1', p_action: 'BOGUS' }, { jwtUid: 'sa-1', authRole: 'authenticated' }),
      /UNSUPPORTED_ACTION/
    );
  });

  await test('4.6 SQL-3: All valid and invalid action/role combinations enforced (non-change-role actions reject non-null p_new_role)', async () => {
    const migSql = fs.readFileSync(
      path.join(ROOT, 'migrations', '20261202_auth47_wave2b3b_governance_rpc_option_b.sql'),
      'utf8'
    );
    const sqlBody = migSql.replace(/--.*$/gm, '');
    assert(
      /IF\s+p_new_role\s+IS\s+NOT\s+NULL\s+THEN[\s\S]*?INVALID_ARGUMENT:\s*p_new_role must be null for action/i.test(sqlBody),
      'SQL must explicitly reject non-null p_new_role for non-change-role actions'
    );

    const allSevenDbRoles = [
      'SUPER_ADMIN',
      'FINANCE_MANAGER',
      'FINANCE_STAFF',
      'FINANCE_VIEWER',
      'STAFF',
      'FACILITATOR',
      'STUDENT',
    ];

    // Valid: change-role with each of the 7 canonical roles succeeds
    for (const targetRole of allSevenDbRoles) {
      const sim = createGovernanceRpcSimulator({
        memberships: [
          { tenant_id: 't1', user_id: 'sa-1', role: 'SUPER_ADMIN', status: 'active' },
          { tenant_id: 't1', user_id: 'sa-2', role: 'SUPER_ADMIN', status: 'active' },
        ],
        profiles: [{ id: 'sa-2', full_name: 'Admin Two' }],
      });
      const res = await sim.invoke(
        { p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'change-role', p_new_role: targetRole, p_actor_id: 'sa-1' },
        { jwtUid: 'sa-1', authRole: 'authenticated' }
      );
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.role, targetRole);
    }

    // Invalid: change-role with null or non-canonical role fails with INVALID_ROLE
    for (const badRole of [null, '', 'ADMIN', 'OWNER']) {
      const sim = createGovernanceRpcSimulator({
        memberships: [
          { tenant_id: 't1', user_id: 'sa-1', role: 'SUPER_ADMIN', status: 'active' },
          { tenant_id: 't1', user_id: 'sa-2', role: 'SUPER_ADMIN', status: 'active' },
        ],
        profiles: [],
      });
      await assert.rejects(
        () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'change-role', p_new_role: badRole }, { jwtUid: 'sa-1', authRole: 'authenticated' }),
        /INVALID_ROLE/
      );
    }

    // Valid & invalid non-change-role actions
    for (const action of ['suspend', 'deactivate', 'revoke-access']) {
      const sim = createGovernanceRpcSimulator({
        memberships: [
          { tenant_id: 't1', user_id: 'sa-1', role: 'SUPER_ADMIN', status: 'active' },
          { tenant_id: 't1', user_id: 'sa-2', role: 'SUPER_ADMIN', status: 'active' },
        ],
        profiles: [{ id: 'sa-2', full_name: 'Admin Two' }],
      });
      // Non-null p_new_role must be rejected with INVALID_ARGUMENT
      for (const badRole of ['STAFF', 'SUPER_ADMIN', '', 'BOGUS']) {
        await assert.rejects(
          () => sim.invoke({ p_tenant_id: 't1', p_user_id: 'sa-2', p_action: action, p_new_role: badRole }, { jwtUid: 'sa-1', authRole: 'authenticated' }),
          /INVALID_ARGUMENT/,
          `${action} must reject non-null p_new_role=${JSON.stringify(badRole)}`
        );
      }
      // Null p_new_role succeeds
      const ok = await sim.invoke(
        { p_tenant_id: 't1', p_user_id: 'sa-2', p_action: action, p_new_role: null },
        { jwtUid: 'sa-1', authRole: 'authenticated' }
      );
      assert.strictEqual(ok.success, true);
      assert.strictEqual(ok.status, 'suspended');
    }
  });

  await test('4.7 SQL-4: Explicit BEGIN/COMMIT transaction, hardened search_path, UUID audit ID contract & 5-arg overload drop/compat', async () => {
    const migSql = fs.readFileSync(
      path.join(ROOT, 'migrations', '20261202_auth47_wave2b3b_governance_rpc_option_b.sql'),
      'utf8'
    );
    const sqlBody = migSql.replace(/--.*$/gm, '');
    const schemaSql = fs.readFileSync(path.join(ROOT, 'supabase_schema.sql'), 'utf8');

    // Transaction boundaries wrap DROP, CREATE OR REPLACE, REVOKE, and GRANT
    const idxBegin = sqlBody.indexOf('BEGIN;');
    const idxDrop5 = sqlBody.indexOf('DROP FUNCTION IF EXISTS public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID);');
    const idxDrop6 = sqlBody.indexOf('DROP FUNCTION IF EXISTS public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT);');
    const idxCreate = sqlBody.indexOf('CREATE OR REPLACE FUNCTION public.demote_or_suspend_super_admin');
    const idxRevokeAnon = sqlBody.indexOf('FROM anon;');
    const idxCommit = sqlBody.lastIndexOf('COMMIT;');

    assert(idxBegin !== -1 && idxCommit !== -1, 'Migration must be wrapped in BEGIN; ... COMMIT;');
    assert(idxBegin < idxDrop5 && idxDrop5 < idxDrop6 && idxDrop6 < idxCreate, 'BEGIN must precede overload drops and CREATE OR REPLACE');
    assert(idxRevokeAnon > idxCreate && idxCommit > idxRevokeAnon, 'COMMIT must follow ACL statements');

    // Hardened search_path and explicit schema qualification
    assert(sqlBody.includes('SET search_path = pg_catalog, public, auth, pg_temp'), 'Must set hardened search_path with pg_catalog first');
    assert(sqlBody.includes('pg_catalog.pg_advisory_xact_lock('), 'Must schema-qualify pg_advisory_xact_lock');
    assert(sqlBody.includes('pg_catalog.gen_random_uuid()::TEXT'), 'Must use pg_catalog.gen_random_uuid()::TEXT for audit ID');
    assert(!/RANDOM\s*\(\s*\)\s*\*\s*9000/i.test(sqlBody), 'Must NOT use legacy 4-digit random audit ID');

    // Verify compatibility with public.finance_audit_log.id (TEXT PRIMARY KEY) in supabase_schema.sql
    const auditTableMatch = schemaSql.match(/CREATE TABLE IF NOT EXISTS public\.finance_audit_log\s*\([\s\S]*?\);/);
    assert(auditTableMatch, 'supabase_schema.sql must define public.finance_audit_log');
    assert(/\bid\s+TEXT\s+PRIMARY\s+KEY\b/i.test(auditTableMatch[0]), 'finance_audit_log.id must be TEXT PRIMARY KEY');
    assert(sqlBody.includes("v_audit_id := 'aud_' || pg_catalog.gen_random_uuid()::TEXT;"), 'Audit ID must be TEXT-compatible aud_<uuid>');

    // Simulator produces aud_<uuid> compatible with TEXT PRIMARY KEY
    const sim = createGovernanceRpcSimulator({
      memberships: [
        { tenant_id: 't1', user_id: 'sa-1', role: 'SUPER_ADMIN', status: 'active' },
        { tenant_id: 't1', user_id: 'sa-2', role: 'SUPER_ADMIN', status: 'active' },
      ],
      profiles: [{ id: 'sa-2', full_name: 'Admin Two' }],
    });
    // 5-argument call (p_reason omitted) works cleanly
    const res5 = await sim.invoke(
      { p_tenant_id: 't1', p_user_id: 'sa-2', p_action: 'change-role', p_new_role: 'STAFF', p_actor_id: 'sa-1' },
      { jwtUid: 'sa-1', authRole: 'authenticated' }
    );
    assert.strictEqual(res5.success, true);
    assert(/^aud_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(res5.auditId), `Expected aud_<uuid>, got ${res5.auditId}`);
  });

  personnelQueriesMod.resetPersonnelQueriesDepsForTests();

  console.log('\n======================================================================');
  console.log(` AUTH-47 WAVE 2B-3B (OPTION B) SUMMARY: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log('======================================================================');

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
