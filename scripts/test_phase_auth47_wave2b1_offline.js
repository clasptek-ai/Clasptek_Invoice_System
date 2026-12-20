'use strict';

/**
 * scripts/test_phase_auth47_wave2b1_offline.js
 * Narrowly scoped offline regression suite for CLASPTEK AUTH-47 Group 2, Wave 2B-1 & Wave 2B-1.1.
 * Strictly OFFLINE: zero database, network, Supabase, or external-system calls.
 *
 * Covers all four Wave 2B-1 deliverables + Wave 2B-1.1 hardening:
 * 1. lib/config/navigation.ts — DEC-2 navigation restrictions + C328 Facilitator Cohort Assigned preservation
 * 2. app/api/admin/users/route.ts — exhaustive 7-role CANONICAL_TO_DB_ROLE mapping + 404 missing-membership check + tenant filter + C340/C218 preservation
 * 3. app/api/admin/personnel/route.ts — fail-closed 7-category dependency & attribution checks with exact .eq() filter verification + strict deletedCount === 1 hardening
 * 4. app/people-access/PeopleAccessPageClient.tsx — strict 7-count + canDelete validation, stale-request/abort/unmount/modal-close guards, duplicate-submission lock + active-target verification, C340 preservation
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

function makeCompleteDepPayload(overrides = {}) {
  return {
    success: true,
    dependencyCheckUnavailable: false,
    payslipCount: 0,
    reportCount: 0,
    trainingSessionCount: 0,
    facilitatorSessionCount: 0,
    meetingCount: 0,
    cohortLeadCount: 0,
    auditLogCount: 0,
    canDelete: true,
    ...overrides,
  };
}

function hasEqPair(eqs, col, val) {
  return eqs.some(([c, v]) => c === col && v === val);
}

async function main() {
  console.log('======================================================================');
  console.log(' CLASPTEK AUTH-47 — WAVE 2B-1 / 2B-1.1 OFFLINE REGRESSION SUITE');
  console.log('======================================================================\n');

  const nextServerMock = makeNextServerMock();
  const typesAuth = loadTsModule('types/auth.ts');

  // -------------------------------------------------------------------------
  // 1. Navigation DEC-2 Restrictions & C328 Preservation
  // -------------------------------------------------------------------------
  console.log('[1/4] lib/config/navigation.ts — DEC-2 & C328 Preservation:');
  const navMod = loadTsModule('lib/config/navigation.ts', {
    '@/types/auth': typesAuth,
    '@/types/navigation': {},
  });

  const navIdsFor = (role) =>
    navMod.getNavigationForRole(role).flatMap((s) => s.items.map((i) => i.id));

  await test('Super Admin retains Enquiries, Students, Enrolments, Attendance, Eligibility, Certificates, Cohorts', () => {
    const ids = navIdsFor('Super Admin');
    for (const id of ['enquiries', 'students', 'enrolments', 'attendance', 'completions', 'certificates', 'cohorts', 'meetings']) {
      assert(ids.includes(id), `Super Admin missing ${id}`);
    }
  });

  await test('Finance Manager is denied Enquiries, Students, Enrolments, Attendance, Certificate Eligibility, Certificates (DEC-2)', () => {
    const ids = navIdsFor('Finance Manager');
    for (const forbidden of ['enquiries', 'students', 'enrolments', 'attendance', 'completions', 'certificates']) {
      assert(!ids.includes(forbidden), `Finance Manager must not see ${forbidden}`);
    }
    assert(ids.includes('meetings'), 'Finance Manager must retain Meetings');
    assert(ids.includes('cohorts'), 'Finance Manager must retain Cohorts');
    assert(ids.includes('usersRoles'), 'Finance Manager must retain People & Access');
  });

  await test('Facilitator sees Attendance, Meetings, and Cohorts relabeled as "Cohort Assigned" (C328) while denied DEC-2 admin items', () => {
    const sections = navMod.getNavigationForRole('Facilitator');
    const items = sections.flatMap((s) => s.items);
    const ids = items.map((i) => i.id);
    assert(ids.includes('attendance'), 'Facilitator must see Attendance');
    assert(ids.includes('meetings'), 'Facilitator must see Meetings');
    assert(ids.includes('cohorts'), 'Facilitator must see Cohorts');
    const cohortItem = items.find((i) => i.id === 'cohorts');
    assert.strictEqual(cohortItem.label, 'Cohort Assigned', 'Facilitator cohorts label must be "Cohort Assigned"');
    for (const forbidden of ['enquiries', 'students', 'enrolments', 'completions', 'certificates']) {
      assert(!ids.includes(forbidden), `Facilitator must not see ${forbidden}`);
    }
  });

  await test('Staff, Finance Staff, Finance Viewer, and Student are denied Enquiries, Students, Enrolments, Attendance, Certificates', () => {
    for (const role of ['Staff', 'Finance Staff', 'Finance Viewer', 'Student']) {
      const ids = navIdsFor(role);
      for (const forbidden of ['enquiries', 'students', 'enrolments', 'attendance', 'completions', 'certificates']) {
        assert(!ids.includes(forbidden), `${role} must not see ${forbidden}`);
      }
    }
  });

  // -------------------------------------------------------------------------
  // 2. Seven-Role CANONICAL_TO_DB_ROLE Mapping & Missing-Membership 404
  // -------------------------------------------------------------------------
  console.log('\n[2/4] app/api/admin/users/route.ts — 7-Role Mapping & C340/C218 Preservation:');

  let lastMembershipUpdate = null;
  let lastMembershipUpdateEqs = [];
  let lastProfileUpdate = null;
  let membershipUpdateReturnsRow = true;
  let auditLogCalls = 0;

  const mockSupabaseForUsers = {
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
              maybeSingle: async () => ({ data: { role: 'STAFF', status: 'active' }, error: null }),
            };
            return chain;
          },
          update: (payload) => {
            lastMembershipUpdate = payload;
            lastMembershipUpdateEqs = [];
            const chain = {
              eq: (col, val) => {
                lastMembershipUpdateEqs.push([col, val]);
                return chain;
              },
              select: () => ({
                maybeSingle: async () => ({
                  data: membershipUpdateReturnsRow ? { user_id: 'target-user-1', role: payload.role } : null,
                  error: null,
                }),
              }),
            };
            return chain;
          },
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  };

  const mockServiceClientForUsers = {
    from: (table) => {
      if (table === 'profiles') {
        return {
          update: (payload) => {
            lastProfileUpdate = payload;
            return { eq: async () => ({ error: null }) };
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
        session: { user: { id: 'super-admin-1' }, role: 'Super Admin', tenantId: 'tenant-1' },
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
      recordFinanceAuditLogFailClosed: async () => {
        auditLogCalls++;
      },
    },
    '@/lib/finance/queries': { recordFinanceAuditLog: async () => {} },
    '@/lib/supabase/server': {
      createServerClient: async () => mockSupabaseForUsers,
      createSupabaseServiceClient: () => mockServiceClientForUsers,
    },
    '@/types/auth': typesAuth,
  });

  const expectedRoleMap = {
    'Super Admin': 'SUPER_ADMIN',
    'Finance Manager': 'FINANCE_MANAGER',
    'Finance Staff': 'FINANCE_STAFF',
    'Finance Viewer': 'FINANCE_VIEWER',
    'Staff': 'STAFF',
    'Facilitator': 'FACILITATOR',
    'Student': 'STUDENT',
  };

  await test('All 7 canonical roles map to exact PostgreSQL role values with tenant-scoped update filters', async () => {
    membershipUpdateReturnsRow = true;
    for (const [canonicalRole, expectedDbRole] of Object.entries(expectedRoleMap)) {
      lastMembershipUpdate = null;
      lastProfileUpdate = null;
      const res = await usersRouteMod.PATCH(
        makeRequest('http://localhost/api/admin/users', {
          action: 'change-role',
          userId: 'target-user-1',
          role: canonicalRole,
        })
      );
      assert.strictEqual(res.status, 200, `Expected 200 for ${canonicalRole}, got ${res.status}`);
      assert.strictEqual(lastMembershipUpdate.role, expectedDbRole, `${canonicalRole} must map to ${expectedDbRole}`);
      assert.strictEqual(lastProfileUpdate, null, `Option B: change-role for ${canonicalRole} must NOT write profiles.role`);
      assert(hasEqPair(lastMembershipUpdateEqs, 'user_id', 'target-user-1'), 'Membership update must filter user_id');
      assert(hasEqPair(lastMembershipUpdateEqs, 'tenant_id', 'tenant-1'), 'Membership update must filter tenant_id');
    }
  });

  await test('Unmapped/invalid role is rejected with HTTP 400', async () => {
    const res = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', {
        action: 'change-role',
        userId: 'target-user-1',
        role: 'ROGUE_ADMIN',
      })
    );
    assert.strictEqual(res.status, 400);
  });

  await test('Missing membership row returns HTTP 404 without updating profiles or writing audit log', async () => {
    membershipUpdateReturnsRow = false;
    lastProfileUpdate = null;
    const beforeAudit = auditLogCalls;
    const res = await usersRouteMod.PATCH(
      makeRequest('http://localhost/api/admin/users', {
        action: 'change-role',
        userId: 'missing-user',
        role: 'Facilitator',
      })
    );
    assert.strictEqual(res.status, 404, `Expected 404, got ${res.status}`);
    assert.strictEqual(lastProfileUpdate, null, 'Must not update profiles when membership row is missing');
    assert.strictEqual(auditLogCalls, beforeAudit, 'Must not audit role change when membership row is missing');
    membershipUpdateReturnsRow = true;
  });

  await test('app/api/admin/users/route.ts preserves C340 resend-invite auth lookup and C218–C220 fail-closed governance (static check)', () => {
    const usersSrc = fs.readFileSync(path.join(ROOT, 'app/api/admin/users/route.ts'), 'utf8');
    const queriesSrc = fs.readFileSync(path.join(ROOT, 'lib/admin/personnel-queries.ts'), 'utf8');
    assert(usersSrc.includes('resendUserInvitation('), 'Must delegate resend-invite to resendUserInvitation');
    assert(queriesSrc.includes('serviceClient.auth.admin.getUserById(targetUserId)'), 'Must preserve C340 resend-invite authoritative email lookup in resendUserInvitation');
    assert(usersSrc.includes('executeAtomicSuperAdminGovernance'), 'Must preserve atomic Super Admin governance');
    assert(usersSrc.includes('recordFinanceAuditLogFailClosed'), 'Must preserve fail-closed audit logging');
    assert(!usersSrc.includes('inviteUserByEmail'), 'Must not include stale main provision-invite inviteUserByEmail');
  });

  // -------------------------------------------------------------------------
  // 3. Personnel API Fail-Closed 7-Category Dependency & Deletion Hardening
  // -------------------------------------------------------------------------
  console.log('\n[3/4] app/api/admin/personnel/route.ts — Filter Verification, 7-Category Checks & Deletion Count Hardening:');

  let depCounts = {};
  let depErrorTable = null;
  let deleteResult = { error: null, count: 1 };
  let targetPersonnel = { id: 'pers-1', tenant_id: 'tenant-1', user_id: 'other-user', employee_id: 'EMP-01', full_name: 'Jane Doe' };
  let deleteCalled = false;
  let personnelAuditCalls = 0;
  let recordedQueries = [];

  const makeMockSupabaseForPersonnel = () => ({
    from: (table) => {
      if (table === 'personnel') {
        return {
          select: () => {
            const eqs = [];
            const chain = {
              eq: (col, val) => {
                eqs.push([col, val]);
                return chain;
              },
              single: async () => {
                recordedQueries.push({ table, op: 'select', eqs });
                return {
                  data: targetPersonnel,
                  error: targetPersonnel ? null : { message: 'Not found' },
                };
              },
            };
            return chain;
          },
          delete: () => {
            deleteCalled = true;
            const eqs = [];
            const chain = {
              eq: (col, val) => {
                eqs.push([col, val]);
                return chain;
              },
              then: (resolve, reject) => {
                recordedQueries.push({ table, op: 'delete', eqs });
                return Promise.resolve(deleteResult).then(resolve, reject);
              },
            };
            return chain;
          },
        };
      }
      const makeChain = () => {
        const eqs = [];
        const res =
          depErrorTable === table
            ? { count: null, error: { message: 'simulated db timeout' } }
            : { count: Object.prototype.hasOwnProperty.call(depCounts, table) ? depCounts[table] : 0, error: null };
        const chain = {
          eq: (col, val) => {
            eqs.push([col, val]);
            return chain;
          },
          then: (resolve, reject) => {
            recordedQueries.push({ table, op: 'count', eqs });
            return Promise.resolve(res).then(resolve, reject);
          },
        };
        return chain;
      };
      return { select: () => makeChain() };
    },
  });

  const personnelRouteMod = loadTsModule('app/api/admin/personnel/route.ts', {
    'next/server': nextServerMock,
    '@/lib/auth/server': {
      requireAuth: async () => ({
        session: { user: { id: 'actor-1' }, role: 'Finance Manager', tenantId: 'tenant-1' },
        errorResponse: null,
      }),
    },
    '@/lib/admin/personnel-queries': {
      getAdminPersonnelList: async () => [],
      createPersonnelRecord: async () => ({ success: true }),
      updatePersonnelRecord: async () => ({ success: true }),
    },
    '@/lib/finance/queries': {
      recordFinanceAuditLog: async () => {
        personnelAuditCalls++;
      },
    },
    '@/lib/supabase/server': {
      createServerClient: async () => makeMockSupabaseForPersonnel(),
    },
  });

  const expectedSevenFilters = [
    { table: 'payslips', eqs: [['personnel_id', 'pers-1'], ['tenant_id', 'tenant-1']] },
    { table: 'facilitator_reports', eqs: [['facilitator_id', 'pers-1'], ['tenant_id', 'tenant-1']] },
    { table: 'training_sessions', eqs: [['facilitator_id', 'pers-1'], ['tenant_id', 'tenant-1']] },
    { table: 'facilitator_sessions', eqs: [['facilitator_id', 'pers-1'], ['tenant_id', 'tenant-1']] },
    { table: 'meetings', eqs: [['facilitator_id', 'pers-1'], ['tenant_id', 'tenant-1']] },
    { table: 'cohorts', eqs: [['lead_facilitator_id', 'pers-1'], ['tenant_id', 'tenant-1']] },
    {
      table: 'finance_audit_log',
      eqs: [
        ['entity_type', 'personnel'],
        ['entity_id', 'pers-1'],
        ['tenant_id', 'tenant-1'],
      ],
    },
  ];
  const allSevenTables = expectedSevenFilters.map((f) => f.table);

  await test('GET check-dependencies enforces exact tenant_id and attribution .eq() filters across all 7 tables', async () => {
    depCounts = {};
    depErrorTable = null;
    recordedQueries = [];
    const res = await personnelRouteMod.GET(
      makeRequest('http://localhost/api/admin/personnel?action=check-dependencies&id=pers-1')
    );
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.canDelete, true);

    for (const expected of expectedSevenFilters) {
      const q = recordedQueries.find((item) => item.table === expected.table && item.op === 'count');
      assert(q, `Expected count query against table ${expected.table}`);
      for (const [col, val] of expected.eqs) {
        assert(
          hasEqPair(q.eqs, col, val),
          `Table ${expected.table} query missing .eq('${col}', '${val}'); got ${JSON.stringify(q.eqs)}`
        );
      }
    }
  });

  await test('GET check-dependencies and DELETE both fail closed with HTTP 503 whenever ANY of the 7 tables errors', async () => {
    depCounts = {};
    for (const tbl of allSevenTables) {
      depErrorTable = tbl;
      const getRes = await personnelRouteMod.GET(
        makeRequest('http://localhost/api/admin/personnel?action=check-dependencies&id=pers-1')
      );
      const getBody = await getRes.json();
      assert.strictEqual(getRes.status, 503, `GET table ${tbl} error must return 503`);
      assert.strictEqual(getBody.dependencyCheckUnavailable, true);

      deleteCalled = false;
      const delRes = await personnelRouteMod.DELETE(
        makeRequest('http://localhost/api/admin/personnel?id=pers-1')
      );
      const delBody = await delRes.json();
      assert.strictEqual(delRes.status, 503, `DELETE table ${tbl} error must return 503`);
      assert.strictEqual(delBody.dependencyCheckUnavailable, true);
      assert.strictEqual(deleteCalled, false, `DELETE must not execute when ${tbl} query errors`);
    }
    depErrorTable = null;
  });

  await test('DELETE returns HTTP 409 DEPENDENCIES_OR_ATTRIBUTION_EXIST and never deletes for EACH of the 7 categories', async () => {
    depErrorTable = null;
    for (const tbl of allSevenTables) {
      depCounts = { [tbl]: 1 };
      deleteCalled = false;
      const res = await personnelRouteMod.DELETE(
        makeRequest('http://localhost/api/admin/personnel?id=pers-1')
      );
      const body = await res.json();
      assert.strictEqual(res.status, 409, `Table ${tbl} dependency must return 409`);
      assert.strictEqual(body.code, 'DEPENDENCIES_OR_ATTRIBUTION_EXIST');
      assert.strictEqual(deleteCalled, false, `Must not call delete() when ${tbl} has dependencies`);
    }
    depCounts = {};
  });

  await test('DELETE enforces exact deletedCount === 1 (count 0 -> 404, null/undefined/invalid -> 500 with zero audit, 23503 -> 409, tenant-scoped delete)', async () => {
    depCounts = {};
    depErrorTable = null;
    const beforeAudits = personnelAuditCalls;

    // 23503 FK violation -> 409
    deleteResult = { error: { code: '23503', message: 'fk violation' }, count: null };
    const fkRes = await personnelRouteMod.DELETE(makeRequest('http://localhost/api/admin/personnel?id=pers-1'));
    assert.strictEqual(fkRes.status, 409);
    assert.strictEqual(personnelAuditCalls, beforeAudits);

    // Count 0 -> 404 ALREADY_DELETED, zero audit
    deleteResult = { error: null, count: 0 };
    const zeroRes = await personnelRouteMod.DELETE(makeRequest('http://localhost/api/admin/personnel?id=pers-1'));
    const zeroBody = await zeroRes.json();
    assert.strictEqual(zeroRes.status, 404);
    assert.strictEqual(zeroBody.code, 'ALREADY_DELETED');
    assert.strictEqual(personnelAuditCalls, beforeAudits, 'Count 0 must not write audit log');

    // Count null, undefined, negative, string, or >1 -> 500 DELETION_COUNT_UNVERIFIED, zero audit (F-W2B1-L2)
    for (const badCount of [null, undefined, -1, '1', 2]) {
      deleteResult = { error: null, count: badCount };
      const badRes = await personnelRouteMod.DELETE(makeRequest('http://localhost/api/admin/personnel?id=pers-1'));
      const badBody = await badRes.json();
      assert.strictEqual(badRes.status, 500, `deletedCount=${String(badCount)} must return 500`);
      assert.strictEqual(badBody.code, 'DELETION_COUNT_UNVERIFIED');
      assert.strictEqual(personnelAuditCalls, beforeAudits, `deletedCount=${String(badCount)} must not write audit log`);
    }

    // Exact count === 1 -> 200 + exactly 1 audit + tenant-scoped delete filter
    recordedQueries = [];
    deleteResult = { error: null, count: 1 };
    const okRes = await personnelRouteMod.DELETE(makeRequest('http://localhost/api/admin/personnel?id=pers-1'));
    assert.strictEqual(okRes.status, 200);
    assert.strictEqual(personnelAuditCalls, beforeAudits + 1);
    const delQuery = recordedQueries.find((q) => q.table === 'personnel' && q.op === 'delete');
    assert(delQuery, 'Expected personnel delete query');
    assert(hasEqPair(delQuery.eqs, 'id', 'pers-1'), 'DELETE must filter id=pers-1');
    assert(hasEqPair(delQuery.eqs, 'tenant_id', 'tenant-1'), 'DELETE must filter tenant_id=tenant-1');
  });

  // -------------------------------------------------------------------------
  // 4. PeopleAccessPageClient Hardening (L1, L3) & C340 Preservation
  // -------------------------------------------------------------------------
  console.log('\n[4/4] app/people-access/PeopleAccessPageClient.tsx — 7-Count Validation, Confirmation Guard & C340 Preservation:');

  const reactMock = {
    useState: (v) => [v, () => {}],
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
    useEffect: () => {},
    useCallback: (fn) => fn,
  };

  const clientMod = loadTsModule('app/people-access/PeopleAccessPageClient.tsx', {
    react: reactMock,
    '../../lib/admin/personnel-queries': {},
    '@/types/auth': typesAuth,
    '@/lib/utils/csv': { downloadSafeCsv: () => {} },
    '@/lib/hooks/usePagination': { usePagination: () => ({}) },
    '@/components/tables/Pagination': { Pagination: () => null },
    '@/components/tables/TableSelectionBar': { TableSelectionBar: () => null },
    '@/components/tables/RecordLifecycleModal': { RecordLifecycleModal: () => null },
    '@/components/tables/SortableHeader': { SortableHeader: () => null },
  });

  const allSevenCountFields = [
    'payslipCount',
    'reportCount',
    'trainingSessionCount',
    'facilitatorSessionCount',
    'meetingCount',
    'cohortLeadCount',
    'auditLogCount',
  ];

  await test('runPeopleDependencyCheck accepts valid 7-count response with canDelete: true and blocks valid non-zero dependency response (L1)', async () => {
    const tracker = clientMod.createPeopleDependencyCheckTracker();
    let state = { isOpen: false, actionType: 'DELETE', dependencies: [] };
    const setState = (updater) => {
      state = typeof updater === 'function' ? updater(state) : updater;
    };

    await clientMod.runPeopleDependencyCheck({
      target: { id: 'p-1', fullName: 'Eligible Staff' },
      tracker,
      setLifecycleModal: setState,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => makeCompleteDepPayload(),
      }),
    });
    assert.strictEqual(state.isBlocked, false);
    assert.strictEqual(state.dependencyCheckUnavailable, false);
    assert.strictEqual(state.isLoading, false);

    await clientMod.runPeopleDependencyCheck({
      target: { id: 'p-2', fullName: 'Blocked Staff' },
      tracker,
      setLifecycleModal: setState,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => makeCompleteDepPayload({ meetingCount: 1, canDelete: false }),
      }),
    });
    assert.strictEqual(state.isBlocked, true);
    assert.strictEqual(state.dependencyCheckUnavailable, false);
    assert.strictEqual(state.isLoading, false);
  });

  await test('runPeopleDependencyCheck fails closed when ANY of the 7 counts is missing/malformed or canDelete is missing/false (L1)', async () => {
    for (const field of allSevenCountFields) {
      for (const badVal of [undefined, null, -1, 1.5, '0', Number.NaN]) {
        const tracker = clientMod.createPeopleDependencyCheckTracker();
        let state = { isOpen: false, actionType: 'DELETE', dependencies: [] };
        const setState = (updater) => {
          state = typeof updater === 'function' ? updater(state) : updater;
        };
        const payload = makeCompleteDepPayload();
        if (badVal === undefined) {
          delete payload[field];
        } else {
          payload[field] = badVal;
        }

        await clientMod.runPeopleDependencyCheck({
          target: { id: 'p-bad', fullName: 'Bad Payload Staff' },
          tracker,
          setLifecycleModal: setState,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => payload,
          }),
        });
        assert.strictEqual(state.isBlocked, true, `${field}=${String(badVal)} must block deletion`);
        assert.strictEqual(state.dependencyCheckUnavailable, true, `${field}=${String(badVal)} must mark unavailable`);
        assert.strictEqual(state.isLoading, false);
      }
    }

    // Missing canDelete must mark unavailable and block
    {
      const tracker = clientMod.createPeopleDependencyCheckTracker();
      let state = { isOpen: false, actionType: 'DELETE', dependencies: [] };
      const setState = (updater) => {
        state = typeof updater === 'function' ? updater(state) : updater;
      };
      const payload = makeCompleteDepPayload();
      delete payload.canDelete;
      await clientMod.runPeopleDependencyCheck({
        target: { id: 'p-nocan', fullName: 'No CanDelete' },
        tracker,
        setLifecycleModal: setState,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => payload }),
      });
      assert.strictEqual(state.isBlocked, true);
      assert.strictEqual(state.dependencyCheckUnavailable, true);
    }

    // canDelete: false with all 7 counts 0 must STILL block deletion
    {
      const tracker = clientMod.createPeopleDependencyCheckTracker();
      let state = { isOpen: false, actionType: 'DELETE', dependencies: [] };
      const setState = (updater) => {
        state = typeof updater === 'function' ? updater(state) : updater;
      };
      await clientMod.runPeopleDependencyCheck({
        target: { id: 'p-falsecan', fullName: 'False CanDelete' },
        tracker,
        setLifecycleModal: setState,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => makeCompleteDepPayload({ canDelete: false }),
        }),
      });
      assert.strictEqual(state.isBlocked, true, 'canDelete: false must block deletion even when counts are 0');
    }
  });

  await test('runPeopleDependencyCheck fails closed on HTTP 503 and network error', async () => {
    const tracker = clientMod.createPeopleDependencyCheckTracker();
    let state = { isOpen: false, actionType: 'DELETE', dependencies: [] };
    const setState = (updater) => {
      state = typeof updater === 'function' ? updater(state) : updater;
    };

    await clientMod.runPeopleDependencyCheck({
      target: { id: 'p-1', fullName: 'Test Staff' },
      tracker,
      setLifecycleModal: setState,
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        json: async () => ({ success: false, dependencyCheckUnavailable: true, error: 'DB unavailable' }),
      }),
    });
    assert.strictEqual(state.isBlocked, true);
    assert.strictEqual(state.dependencyCheckUnavailable, true);
    assert.strictEqual(state.isLoading, false);

    await clientMod.runPeopleDependencyCheck({
      target: { id: 'p-1', fullName: 'Test Staff' },
      tracker,
      setLifecycleModal: setState,
      fetchImpl: async () => {
        throw new Error('Network down');
      },
    });
    assert.strictEqual(state.isBlocked, true);
    assert.strictEqual(state.dependencyCheckUnavailable, true);
    assert.strictEqual(state.isLoading, false);
  });

  await test('runPeopleDependencyCheck drops stale out-of-order responses, aborts superseded request, and respects modal close / unmount', async () => {
    const tracker = clientMod.createPeopleDependencyCheckTracker();
    let state = { isOpen: false, actionType: 'DELETE', dependencies: [] };
    const setState = (updater) => {
      state = typeof updater === 'function' ? updater(state) : updater;
    };

    let firstSignal = null;
    let resolveFirst;
    const firstPromise = clientMod.runPeopleDependencyCheck({
      target: { id: 'p-old', fullName: 'Old Target' },
      tracker,
      setLifecycleModal: setState,
      fetchImpl: (_url, init) => {
        firstSignal = init && init.signal;
        return new Promise((resolve) => {
          resolveFirst = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => makeCompleteDepPayload(),
            });
        });
      },
    });

    await clientMod.runPeopleDependencyCheck({
      target: { id: 'p-new', fullName: 'New Target' },
      tracker,
      setLifecycleModal: setState,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => makeCompleteDepPayload({ payslipCount: 2, canDelete: false }),
      }),
    });

    assert(firstSignal && firstSignal.aborted === true, 'Superseded request AbortController signal must be aborted');
    resolveFirst();
    await firstPromise;
    assert.strictEqual(state.target.id, 'p-new');
    assert.strictEqual(state.isBlocked, true, 'Stale response must not unblock deletion');

    // Modal close invalidation
    let resolveClosed;
    const closedPromise = clientMod.runPeopleDependencyCheck({
      target: { id: 'p-close', fullName: 'Closing Target' },
      tracker,
      setLifecycleModal: setState,
      fetchImpl: () =>
        new Promise((resolve) => {
          resolveClosed = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => makeCompleteDepPayload(),
            });
        }),
    });
    clientMod.invalidatePeopleDependencyCheck(tracker);
    state = { isOpen: false, actionType: 'DELETE', dependencies: [], isBlocked: false, isLoading: false };
    resolveClosed();
    await closedPromise;
    assert.strictEqual(state.isOpen, false, 'Invalidated check must not reopen closed modal');

    // Unmount guard
    let resolveUnmounted;
    const unmountPromise = clientMod.runPeopleDependencyCheck({
      target: { id: 'p-unmount', fullName: 'Unmounted Target' },
      tracker,
      setLifecycleModal: setState,
      fetchImpl: () =>
        new Promise((resolve) => {
          resolveUnmounted = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => makeCompleteDepPayload(),
            });
        }),
    });
    tracker.isMounted = false;
    resolveUnmounted();
    await unmountPromise;
    assert.strictEqual(state.isBlocked, true, 'Unmounted resolution must not transition state to unblocked');
  });

  await test('executePeopleDeleteConfirmation blocks duplicate clicks, active-target mismatch, and unavailable/blocked state, and releases lock on failure (L3)', async () => {
    const tracker = clientMod.createPeopleDependencyCheckTracker();
    tracker.activeTargetId = 'p-ok';

    const eligibleModal = {
      isOpen: true,
      target: { id: 'p-ok', employeeId: 'EMP-09', fullName: 'Eligible Staff' },
      actionType: 'DELETE',
      dependencies: [],
      isBlocked: false,
      dependencyCheckUnavailable: false,
      isLoading: false,
    };

    let fetchCount = 0;
    let isSubmitting = false;
    let personnel = [{ id: 'p-ok', employeeId: 'EMP-09', fullName: 'Eligible Staff' }];
    let modalState = eligibleModal;
    const notifications = [];

    const setIsSubmitting = (v) => {
      isSubmitting = typeof v === 'function' ? v(isSubmitting) : v;
    };
    const setPersonnelList = (u) => {
      personnel = typeof u === 'function' ? u(personnel) : u;
    };
    const setLifecycleModal = (u) => {
      modalState = typeof u === 'function' ? u(modalState) : u;
    };
    const notify = (type, message) => notifications.push({ type, message });

    // 1. Active-target mismatch must block submission
    const mismatchTracker = clientMod.createPeopleDependencyCheckTracker();
    mismatchTracker.activeTargetId = 'p-other';
    const mismatchRes = await clientMod.executePeopleDeleteConfirmation({
      lifecycleModal: eligibleModal,
      tracker: mismatchTracker,
      setIsSubmitting,
      setPersonnelList,
      setLifecycleModal,
      notify,
      fetchImpl: async () => {
        fetchCount++;
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      },
    });
    assert.strictEqual(mismatchRes.submitted, false, 'Active-target mismatch must block submission');
    assert.strictEqual(fetchCount, 0);

    // 2. Unavailable or blocked dependency state must block submission
    for (const badModal of [
      { ...eligibleModal, dependencyCheckUnavailable: true },
      { ...eligibleModal, dependencyCheckUnavailable: undefined },
      { ...eligibleModal, isBlocked: true },
      { ...eligibleModal, isBlocked: undefined },
      { ...eligibleModal, isLoading: true },
      { ...eligibleModal, blockedMessage: 'Blocked' },
    ]) {
      const badRes = await clientMod.executePeopleDeleteConfirmation({
        lifecycleModal: badModal,
        tracker,
        setIsSubmitting,
        setPersonnelList,
        setLifecycleModal,
        notify,
        fetchImpl: async () => {
          fetchCount++;
          return { ok: true, status: 200, json: async () => ({ success: true }) };
        },
      });
      assert.strictEqual(badRes.submitted, false, 'Ineligible modal state must block DELETE');
    }
    assert.strictEqual(fetchCount, 0);

    // 3. Failure path releases lock so retry is possible
    const failRes = await clientMod.executePeopleDeleteConfirmation({
      lifecycleModal: eligibleModal,
      tracker,
      setIsSubmitting,
      setPersonnelList,
      setLifecycleModal,
      notify,
      fetchImpl: async () => {
        fetchCount++;
        return { ok: false, status: 500, json: async () => ({ success: false, error: 'Server error' }) };
      },
    });
    assert.strictEqual(failRes.submitted, true);
    assert.strictEqual(failRes.deleted, false);
    assert.strictEqual(tracker.isDeleting, false, 'Lock must be released after failure');
    assert.strictEqual(isSubmitting, false);
    assert.strictEqual(fetchCount, 1);

    // 4. Concurrent duplicate clicks must send ONLY ONE DELETE request
    fetchCount = 0;
    let resolveDelete;
    const p1 = clientMod.executePeopleDeleteConfirmation({
      lifecycleModal: eligibleModal,
      tracker,
      setIsSubmitting,
      setPersonnelList,
      setLifecycleModal,
      notify,
      fetchImpl: () => {
        fetchCount++;
        return new Promise((resolve) => {
          resolveDelete = () =>
            resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
        });
      },
    });

    const p2 = clientMod.executePeopleDeleteConfirmation({
      lifecycleModal: eligibleModal,
      tracker,
      setIsSubmitting,
      setPersonnelList,
      setLifecycleModal,
      notify,
      fetchImpl: async () => {
        fetchCount++;
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      },
    });

    const r2 = await p2;
    assert.strictEqual(r2.submitted, false, 'Duplicate click while in flight must be blocked');
    assert.strictEqual(fetchCount, 1, 'Duplicate confirmation must NOT send a second DELETE request');

    resolveDelete();
    const r1 = await p1;
    assert.strictEqual(r1.submitted, true);
    assert.strictEqual(r1.deleted, true);
    assert.strictEqual(tracker.isDeleting, false, 'Lock must be released after success');
    assert.strictEqual(tracker.activeTargetId, null, 'Tracker must be invalidated after successful delete');
    assert.strictEqual(personnel.length, 0);
    assert.strictEqual(modalState.isOpen, false);
  });

  await test('PeopleAccessPageClient preserves C340 C1 Super Admin gating and C340 C2 officialWorkEmail/personalEmail semantics (static check)', () => {
    const clientSrc = fs.readFileSync(path.join(ROOT, 'app/people-access/PeopleAccessPageClient.tsx'), 'utf8');
    assert(clientSrc.includes('{isSuperAdmin && ('), 'Must preserve C340 C1 Super Admin-only account creation button');
    assert(clientSrc.includes("p.userId && p.email ? p.email : 'Account unavailable'"), 'Must preserve C340 C2 official work email display');
    assert(clientSrc.includes('p.personalEmail || p.email'), 'Must preserve C340 C2 personalEmail fallback for editing/linking');
    assert(clientSrc.includes('Official Work Email'), 'Must preserve C340 C2 Official Work Email label');
  });

  console.log('\n======================================================================');
  console.log(` AUTH-47 WAVE 2B-1.1 SUMMARY: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log('======================================================================');

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
