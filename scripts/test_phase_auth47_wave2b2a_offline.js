'use strict';

/**
 * scripts/test_phase_auth47_wave2b2a_offline.js
 * Dedicated offline runtime regression suite for CLASPTEK AUTH-47 Group 2, Wave 2B-2A (M1).
 * Strictly OFFLINE: zero database, network, Supabase, or external-system calls.
 *
 * Verifies PATCH /api/admin/users (change-role & preserved governance paths):
 * 1. Membership update + profile mirror update both succeed -> HTTP 200, profileSynced: true, truthful audit
 * 2. Membership succeeds + profile mirror returns error -> HTTP 200, success: true, profileSynced: false, warning, no rollback, no DB error leak
 * 3. Membership succeeds + profile mirror throws -> HTTP 200, success: true, profileSynced: false, warning, no rollback, no exception leak
 * 4. Membership update fails -> sanitized HTTP 500, no profile update, no audit entry, no DB error leak
 * 5. Missing membership -> HTTP 404 preserved, no profile update, no audit entry
 * 6. Fail-closed audit fails after authoritative membership update -> sanitized HTTP 500, authoritativeRoleUpdated: true, accurate profileSynced, no rollback claim
 * 7. Active Super Admin demotion -> routes exclusively through executeAtomicSuperAdminGovernance
 * 8. All 7 canonical roles + unmapped role rejection + runtime C340 resend-invite authoritative Auth email preservation
 */

const assert = require('assert');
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

async function main() {
  console.log('======================================================================');
  console.log(' CLASPTEK AUTH-47 — WAVE 2B-2A (M1) OFFLINE REGRESSION SUITE');
  console.log('======================================================================\n');

  const nextServerMock = makeNextServerMock();
  const typesAuth = loadTsModule('types/auth.ts');

  // Mutable harness controls reset per test
  let callOrder = [];
  let currentMemResponse = { data: { role: 'STAFF', status: 'active' }, error: null };
  let membershipUpdateResponse = { data: { user_id: 'user-target-1', role: 'FACILITATOR' }, error: null };
  let membershipSelectEqs = [];
  let membershipUpdateEqs = [];
  let membershipUpdatePayloads = [];
  let profileUpdateResponse = { error: null };
  let profileUpdateThrows = null;
  let profileUpdateEqs = [];
  let profileUpdatePayloads = [];
  let profileSelectResponse = { data: { email: 'stale.profile@clasptek.org', full_name: 'Ada Lovelace' }, error: null };
  let authAdminGetUserResponse = { data: { user: { email: 'auth.official@clasptek.org' } }, error: null };
  let auditEntries = [];
  let auditThrows = null;
  let atomicGovernanceCalls = [];

  function resetHarness() {
    callOrder = [];
    currentMemResponse = { data: { role: 'STAFF', status: 'active' }, error: null };
    membershipUpdateResponse = { data: { user_id: 'user-target-1', role: 'FACILITATOR' }, error: null };
    membershipSelectEqs = [];
    membershipUpdateEqs = [];
    membershipUpdatePayloads = [];
    profileUpdateResponse = { error: null };
    profileUpdateThrows = null;
    profileUpdateEqs = [];
    profileUpdatePayloads = [];
    profileSelectResponse = { data: { email: 'stale.profile@clasptek.org', full_name: 'Ada Lovelace' }, error: null };
    authAdminGetUserResponse = { data: { user: { email: 'auth.official@clasptek.org' } }, error: null };
    auditEntries = [];
    auditThrows = null;
    atomicGovernanceCalls = [];
  }

  const mockSupabase = {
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
                callOrder.push('membership:select');
                membershipSelectEqs = eqs;
                return currentMemResponse;
              },
            };
            return chain;
          },
          update: (payload) => {
            const eqs = [];
            membershipUpdatePayloads.push(payload);
            const chain = {
              eq: (col, val) => {
                eqs.push([col, val]);
                return chain;
              },
              select: () => ({
                maybeSingle: async () => {
                  callOrder.push('membership:update');
                  membershipUpdateEqs = eqs;
                  return membershipUpdateResponse;
                },
              }),
            };
            return chain;
          },
        };
      }
      throw new Error(`Unexpected server table: ${table}`);
    },
  };

  const mockServiceClient = {
    auth: {
      admin: {
        getUserById: async (uid) => {
          callOrder.push(`auth:getUserById:${uid}`);
          return authAdminGetUserResponse;
        },
      },
    },
    from: (table) => {
      if (table === 'profiles') {
        return {
          select: () => {
            const chain = {
              eq: () => chain,
              maybeSingle: async () => {
                callOrder.push('profiles:select');
                return profileSelectResponse;
              },
            };
            return chain;
          },
          update: (payload) => {
            const eqs = [];
            profileUpdatePayloads.push(payload);
            return {
              eq: async (col, val) => {
                callOrder.push('profiles:update');
                eqs.push([col, val]);
                profileUpdateEqs = eqs;
                if (profileUpdateThrows) throw profileUpdateThrows;
                return profileUpdateResponse;
              },
            };
          },
        };
      }
      throw new Error(`Unexpected service table: ${table}`);
    },
  };

  const usersRouteMod = loadTsModule('app/api/admin/users/route.ts', {
    'next/server': nextServerMock,
    '@/lib/auth/server': {
      requireAuth: async () => ({
        session: {
          user: { id: 'actor-super-admin-1' },
          role: 'Super Admin',
          tenantId: 'tenant-auth-1',
        },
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
      executeAtomicSuperAdminGovernance: async (...args) => {
        callOrder.push('rpc:executeAtomicSuperAdminGovernance');
        atomicGovernanceCalls.push(args);
        return { success: true };
      },
      recordFinanceAuditLogFailClosed: async (entry) => {
        callOrder.push(`audit:${entry.action}`);
        auditEntries.push(entry);
        if (auditThrows) throw auditThrows;
      },
    },
    '@/lib/finance/queries': { recordFinanceAuditLog: async () => {} },
    '@/lib/supabase/server': {
      createServerClient: async () => mockSupabase,
      createSupabaseServiceClient: () => mockServiceClient,
    },
    '@/types/auth': typesAuth,
  });

  // 1. Membership update succeeds; profile update succeeds
  await test('1. Membership + profile mirror both succeed -> HTTP 200, profileSynced: true, truthful audit & exact call order', async () => {
    resetHarness();
    membershipUpdateResponse = { data: { user_id: 'user-target-1', role: 'FACILITATOR' }, error: null };

    const res = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', {
        action: 'change-role',
        userId: 'user-target-1',
        role: 'Facilitator',
      })
    );
    const body = await res.json();

    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.profileSynced, true);
    assert.strictEqual(body.warning, undefined);
    assert.deepStrictEqual(callOrder, [
      'membership:select',
      'membership:update',
      'profiles:update',
      'audit:CHANGE_USER_ROLE',
    ]);
    assert(hasEqPair(membershipSelectEqs, 'user_id', 'user-target-1'));
    assert(hasEqPair(membershipSelectEqs, 'tenant_id', 'tenant-auth-1'));
    assert(hasEqPair(membershipUpdateEqs, 'user_id', 'user-target-1'));
    assert(hasEqPair(membershipUpdateEqs, 'tenant_id', 'tenant-auth-1'));
    assert(hasEqPair(profileUpdateEqs, 'id', 'user-target-1'));
    assert.strictEqual(membershipUpdatePayloads[0].role, 'FACILITATOR');
    assert.strictEqual(profileUpdatePayloads[0].role, 'FACILITATOR');
    assert.strictEqual(auditEntries.length, 1);
    assert.strictEqual(auditEntries[0].tenantId, 'tenant-auth-1');
    assert.strictEqual(auditEntries[0].entityId, 'user-target-1');
    assert.strictEqual(auditEntries[0].newState.role, 'Facilitator');
    assert.strictEqual(auditEntries[0].newState.dbRole, 'FACILITATOR');
    assert.strictEqual(auditEntries[0].newState.profileSynced, true);
  });

  // 2a. Membership update succeeds; profile update returns error
  await test('2a. Membership succeeds + profile mirror returns { error } -> HTTP 200, profileSynced: false, warning, truthful audit, no rollback, no DB error leak', async () => {
    resetHarness();
    membershipUpdateResponse = { data: { user_id: 'user-target-2', role: 'FINANCE_VIEWER' }, error: null };
    profileUpdateResponse = { error: { message: 'PG_INTERNAL_PROFILE_COL_ERR_XYZ' } };

    const res = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', {
        action: 'change-role',
        userId: 'user-target-2',
        role: 'Finance Viewer',
      })
    );
    const body = await res.json();
    const rawJson = JSON.stringify(body);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.profileSynced, false);
    assert(typeof body.warning === 'string' && body.warning.length > 0, 'Must include warning');
    assert(!rawJson.includes('PG_INTERNAL_PROFILE_COL_ERR_XYZ'), 'Must not leak raw DB error');
    assert.strictEqual(membershipUpdatePayloads.length, 1, 'Must NOT attempt blind rollback of tenant_memberships');
    assert.deepStrictEqual(callOrder, [
      'membership:select',
      'membership:update',
      'profiles:update',
      'audit:CHANGE_USER_ROLE',
    ]);
    assert.strictEqual(auditEntries.length, 1);
    assert.strictEqual(auditEntries[0].entityId, 'user-target-2');
    assert.strictEqual(auditEntries[0].newState.role, 'Finance Viewer');
    assert.strictEqual(auditEntries[0].newState.dbRole, 'FINANCE_VIEWER');
    assert.strictEqual(auditEntries[0].newState.profileSynced, false);
    assert(auditEntries[0].reason.toLowerCase().includes('profile mirror'), 'Audit reason must note mirror sync failure');
  });

  // 2b. Membership update succeeds; profile update throws exception
  await test('2b. Membership succeeds + profile mirror throws -> HTTP 200, profileSynced: false, warning, no rollback, no exception leak', async () => {
    resetHarness();
    membershipUpdateResponse = { data: { user_id: 'user-target-3', role: 'STUDENT' }, error: null };
    profileUpdateThrows = new Error('SENSITIVE_SERVICE_KEY_OR_SOCKET_TRACE');

    const res = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', {
        action: 'change-role',
        userId: 'user-target-3',
        role: 'Student',
      })
    );
    const body = await res.json();
    const rawJson = JSON.stringify(body);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.profileSynced, false);
    assert(typeof body.warning === 'string' && body.warning.length > 0);
    assert(!rawJson.includes('SENSITIVE_SERVICE_KEY_OR_SOCKET_TRACE'), 'Must not leak thrown exception text');
    assert.strictEqual(membershipUpdatePayloads.length, 1, 'Must NOT attempt blind rollback');
    assert.strictEqual(auditEntries.length, 1);
    assert.strictEqual(auditEntries[0].newState.profileSynced, false);
  });

  // 3. Membership update fails
  await test('3. Membership update fails -> sanitized HTTP 500, no profile update, no audit entry, no raw DB error leak', async () => {
    resetHarness();
    membershipUpdateResponse = {
      data: null,
      error: { code: '23514', message: 'SECRET_PG_CONSTRAINT_23514_DETAILS' },
    };

    const res = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', {
        action: 'change-role',
        userId: 'user-target-4',
        role: 'Facilitator',
      })
    );
    const body = await res.json();
    const rawJson = JSON.stringify(body);

    assert.strictEqual(res.status, 500);
    assert.strictEqual(body.success, false);
    assert(!rawJson.includes('SECRET_PG_CONSTRAINT_23514_DETAILS'), 'Must sanitize DB error details');
    assert.deepStrictEqual(callOrder, ['membership:select', 'membership:update']);
    assert.strictEqual(profileUpdatePayloads.length, 0, 'Must NOT call profiles.update on membership error');
    assert.strictEqual(auditEntries.length, 0, 'Must NOT create audit entry on membership error');
  });

  // 4. Membership update returns no matching membership
  await test('4. Missing membership -> HTTP 404 preserved, no profile update, no audit entry', async () => {
    resetHarness();
    membershipUpdateResponse = { data: null, error: null };

    const res = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', {
        action: 'change-role',
        userId: 'missing-user-99',
        role: 'Finance Staff',
      })
    );
    const body = await res.json();

    assert.strictEqual(res.status, 404);
    assert.strictEqual(body.success, false);
    assert.deepStrictEqual(callOrder, ['membership:select', 'membership:update']);
    assert.strictEqual(profileUpdatePayloads.length, 0);
    assert.strictEqual(auditEntries.length, 0);
  });

  // 5a & 5b. Audit helper fails after authoritative membership update (both profileSynced true & false)
  await test('5. Audit failure after authoritative membership update -> sanitized HTTP 500, authoritativeRoleUpdated: true, accurate profileSynced, no rollback claim', async () => {
    for (const mirrorOk of [true, false]) {
      resetHarness();
      membershipUpdateResponse = { data: { user_id: 'user-target-5', role: 'FINANCE_MANAGER' }, error: null };
      profileUpdateResponse = mirrorOk ? { error: null } : { error: { message: 'MIRROR_FAIL_XYZ' } };
      auditThrows = new Error('AUDIT_TABLE_LOCK_TIMEOUT_999');

      const res = await usersRouteMod.PATCH(
        makeRequest('http://localhost/api/admin/users', {
          action: 'change-role',
          userId: 'user-target-5',
          role: 'Finance Manager',
        })
      );
      const body = await res.json();
      const rawJson = JSON.stringify(body);

      assert.strictEqual(res.status, 500);
      assert.strictEqual(body.success, false);
      assert.strictEqual(body.code, 'AUDIT_LOG_FAILED_AFTER_ROLE_UPDATE');
      assert.strictEqual(body.authoritativeRoleUpdated, true);
      assert.strictEqual(body.profileSynced, mirrorOk);
      assert(!rawJson.includes('AUDIT_TABLE_LOCK_TIMEOUT_999'), 'Must not leak audit DB internals');
      assert(!rawJson.includes('MIRROR_FAIL_XYZ'), 'Must not leak profile DB internals');
      assert(!String(body.error).toLowerCase().includes('rolled back'), 'Must not imply rollback');
      assert(!String(body.error).toLowerCase().includes('unchanged'), 'Must not claim role was unchanged');
      assert.strictEqual(membershipUpdatePayloads.length, 1, 'Must NOT attempt blind rollback');
    }
  });

  // 6. Active Super Admin demotion uses atomic RPC path unchanged
  await test('6. Active Super Admin demotion routes exclusively through executeAtomicSuperAdminGovernance', async () => {
    resetHarness();
    currentMemResponse = { data: { role: 'SUPER_ADMIN', status: 'active' }, error: null };

    const res = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', {
        action: 'change-role',
        userId: 'user-super-2',
        role: 'Finance Manager',
        reason: 'Quarterly rotation',
      })
    );
    const body = await res.json();

    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.success, true);
    assert.deepStrictEqual(callOrder, ['membership:select', 'rpc:executeAtomicSuperAdminGovernance']);
    assert.strictEqual(atomicGovernanceCalls.length, 1);
    assert.strictEqual(atomicGovernanceCalls[0][0], 'tenant-auth-1');
    assert.strictEqual(atomicGovernanceCalls[0][2], 'user-super-2');
    assert.strictEqual(atomicGovernanceCalls[0][3], 'change-role');
    assert.strictEqual(atomicGovernanceCalls[0][4], 'FINANCE_MANAGER');
    assert.strictEqual(membershipUpdatePayloads.length, 0);
    assert.strictEqual(profileUpdatePayloads.length, 0);
  });

  // 7. Exhaustive 7-role mapping + invalid role rejection + runtime C340 resend-invite check
  await test('7. All 7 canonical roles map accurately, invalid role returns 400, and C340 resend-invite uses authoritative Auth email at runtime', async () => {
    const roleMap = {
      'Super Admin': 'SUPER_ADMIN',
      'Finance Manager': 'FINANCE_MANAGER',
      'Finance Staff': 'FINANCE_STAFF',
      'Finance Viewer': 'FINANCE_VIEWER',
      'Staff': 'STAFF',
      'Facilitator': 'FACILITATOR',
      'Student': 'STUDENT',
    };

    for (const [canonicalRole, expectedDbRole] of Object.entries(roleMap)) {
      resetHarness();
      membershipUpdateResponse = { data: { user_id: 'user-role-check', role: expectedDbRole }, error: null };
      const res = await usersRouteMod.PATCH(
        makeRequest('http://localhost/api/admin/users', {
          action: 'change-role',
          userId: 'user-role-check',
          role: canonicalRole,
        })
      );
      const body = await res.json();
      assert.strictEqual(res.status, 200);
      assert.strictEqual(body.profileSynced, true);
      assert.strictEqual(membershipUpdatePayloads[0].role, expectedDbRole);
      assert.strictEqual(profileUpdatePayloads[0].role, expectedDbRole);
    }

    resetHarness();
    const invalidRes = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', {
        action: 'change-role',
        userId: 'user-role-check',
        role: 'NOT_A_ROLE',
      })
    );
    assert.strictEqual(invalidRes.status, 400);
    assert.strictEqual(membershipUpdatePayloads.length, 0);

    // Runtime C340 resend-invite verification: Auth email overrides stale profile email
    resetHarness();
    const inviteRes = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', {
        action: 'resend-invite',
        userId: 'user-invite-1',
      })
    );
    const inviteBody = await inviteRes.json();
    assert.strictEqual(inviteRes.status, 200);
    assert.strictEqual(inviteBody.success, true);
    assert.strictEqual(inviteBody.email, 'auth.official@clasptek.org', 'Must return authoritative Auth email');
    assert(callOrder.includes('auth:getUserById:user-invite-1'), 'Must invoke serviceClient.auth.admin.getUserById');
    assert.strictEqual(auditEntries.length, 1);
    assert.strictEqual(auditEntries[0].action, 'INVITATION_RESENT');
    assert(
      auditEntries[0].reason.includes('auth.official@clasptek.org'),
      'Audit reason must reference authoritative Auth email'
    );
  });

  console.log('\n======================================================================');
  console.log(` AUTH-47 WAVE 2B-2A (M1) SUMMARY: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log('======================================================================');

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
