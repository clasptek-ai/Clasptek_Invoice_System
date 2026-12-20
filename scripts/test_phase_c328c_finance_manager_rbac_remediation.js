/**
 * scripts/test_phase_c328c_finance_manager_rbac_remediation.js
 *
 * Phase C328C + AUTH-47 DEC-2 / Option B / H10C / FR-04B.1:
 * Finance Manager & Non-Admin Scope Remediation & RBAC Hardening Verification Suite
 *
 * Exercises authoritative role-based access control (RBAC) using REAL canonical role
 * definitions from types/auth.ts and lib/auth/server.ts across:
 * 1.  POST   /api/students
 * 2.  PATCH  /api/students/[id]
 * 3.  DELETE /api/students/[id]
 * 4.  POST   /api/students/[id]/enrol
 * 5.  POST   /api/students/bulk-delete
 * 6.  POST   /api/enrolments/bulk
 * 7.  POST   /api/admissions/enquiries/[id]/register-student
 * 8.  POST   /api/admissions/enquiries/bulk (action: 'DELETE')
 * 9.  POST   /api/admissions/programmes/bulk
 * 10. GET    /api/students (DEC-2: Super Admin 200 OK; Finance Manager & all other roles 403)
 * 11. Real 7-role membership-authoritative resolution & legacy alias rejection (ADMIN, ADMINISTRATOR)
 * 12. C320 Security File Provenance & Invariant Reconciliation
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const Module = require('module');
const ts = require('typescript');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

let totalPassed = 0;
let totalFailed = 0;

async function it(name, fn) {
  try {
    await fn();
    console.log(`  ✔ PASS: ${name}`);
    totalPassed++;
  } catch (err) {
    console.error(`  ✖ FAIL: ${name}`);
    console.error(`         ${err.message}`);
    totalFailed++;
  }
}

function gitBlobSha1(relPath) {
  const normalized = fs.readFileSync(path.join(ROOT, relPath), 'utf8').replace(/\r\n/g, '\n');
  const buf = Buffer.from(normalized, 'utf8');
  return crypto
    .createHash('sha1')
    .update(`blob ${buf.length}\0`)
    .update(buf)
    .digest('hex');
}

function makeNextServerMock() {
  class NextResponse {
    constructor(body, init) {
      this.body = body;
      this.status = (init && init.status) || 200;
    }
    static json(body, init) {
      return new NextResponse(body, init);
    }
    async json() {
      return this.body;
    }
  }
  return { NextResponse, NextRequest: class NextRequest {} };
}

function makeRequest(body = {}, url = 'http://localhost/test') {
  return {
    json: async () => body,
    headers: new Map(),
    url,
  };
}

function compileAndLoadTs(relPath, mocks = {}) {
  const absPath = path.join(ROOT, relPath);
  const code = fs.readFileSync(absPath, 'utf8');
  const transpiled = ts.transpileModule(code, {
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
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) {
      return mocks[spec];
    }
    if (spec.startsWith('@/')) {
      const target = path.join(ROOT, spec.slice(2));
      const tsPath = target.endsWith('.ts') ? target : `${target}.ts`;
      if (fs.existsSync(tsPath)) {
        return compileAndLoadTs(path.relative(ROOT, tsPath), mocks);
      }
    }
    return origRequire(spec);
  };
  mod._compile(transpiled, absPath);
  return mod.exports;
}

// Load REAL canonical role definitions & REAL server auth module
const nextServerMock = makeNextServerMock();
const realTypesAuth = compileAndLoadTs('types/auth.ts');

let currentAuthUser = null;
let currentMemberships = [];

const authSupabaseMock = {
  auth: {
    getUser: async () => {
      if (!currentAuthUser) {
        return { data: { user: null }, error: new Error('No active session') };
      }
      return { data: { user: currentAuthUser }, error: null };
    },
  },
  from: (table) => {
    if (table !== 'tenant_memberships') {
      throw new Error(`Unexpected auth table lookup: ${table}`);
    }
    const chain = {
      select: () => chain,
      eq: () => chain,
      then: (resolve) =>
        resolve({
          data: currentMemberships.filter((m) => m.status === 'active'),
          error: null,
        }),
    };
    return chain;
  },
};

// REAL lib/auth/server.ts driving getAuthoritativeSession & requireAuth against real types/auth.ts
const realServerAuth = compileAndLoadTs('lib/auth/server.ts', {
  'next/server': nextServerMock,
  '@/lib/supabase/server': { createServerClient: async () => authSupabaseMock },
  '@/types/auth': realTypesAuth,
});

function setSessionByDbRole(dbRole, tenantId = 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6', status = 'active') {
  if (dbRole === null) {
    currentAuthUser = null;
    currentMemberships = [];
    return;
  }
  const slug = String(dbRole).toLowerCase().replace(/[^a-z0-9]+/g, '_');
  currentAuthUser = {
    id: `usr_${slug}`,
    email: `${slug}@clasptek.org`,
    user_metadata: { full_name: `Test ${dbRole}` },
  };
  currentMemberships = [{ tenant_id: tenantId, role: dbRole, status }];
}

// Side-effect counters reset before every assertion
const sideEffects = {
  studentsSelect: 0,
  studentsInsert: 0,
  updateStudentProfile: 0,
  deleteStudentSafe: 0,
  createStudentEnrolment: 0,
  enrolmentsSelect: 0,
  registerStudentFromEnquiry: 0,
  deleteEnquiriesSafe: 0,
  programmesSelect: 0,
};

function resetSideEffects() {
  for (const k of Object.keys(sideEffects)) sideEffects[k] = 0;
}

function totalSideEffects() {
  return Object.values(sideEffects).reduce((acc, n) => acc + n, 0);
}

const routeSupabaseMock = {
  from: (table) => {
    const state = { op: 'select', headCount: false };
    const chain = {
      select: (_cols, opts) => {
        if (state.op !== 'insert') {
          state.op = 'select';
          if (table === 'students') sideEffects.studentsSelect++;
          if (table === 'enrolments') sideEffects.enrolmentsSelect++;
          if (table === 'programmes') sideEffects.programmesSelect++;
        }
        state.headCount = Boolean(opts && opts.head);
        return chain;
      },
      insert: (payload) => {
        state.op = 'insert';
        state.payload = payload;
        if (table === 'students') sideEffects.studentsInsert++;
        return chain;
      },
      update: () => {
        state.op = 'update';
        return chain;
      },
      delete: () => {
        state.op = 'delete';
        return chain;
      },
      eq: () => chain,
      ilike: () => chain,
      in: () => chain,
      not: () => chain,
      or: () => chain,
      order: () => chain,
      limit: () => chain,
      range: async () => ({ data: [], error: null }),
      maybeSingle: async () => {
        if (table === 'customers') return { data: { id: 'cust_existing_1' }, error: null };
        return { data: null, error: null };
      },
      single: async () => {
        if (table === 'students' && state.op === 'insert') {
          return { data: state.payload, error: null };
        }
        if (table === 'enquiries') {
          return {
            data: {
              id: 'enq_1',
              tenant_id: 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6',
              student_name: 'Ada Lovelace',
              email: 'ada@example.org',
              phone: '08012345678',
              programme_id: 'prog_1',
              notes: null,
            },
            error: null,
          };
        }
        return { data: { id: 'mock_row_1' }, error: null };
      },
      then: (resolve) => {
        if (state.headCount) {
          return resolve({ data: null, count: 0, error: null });
        }
        if (table === 'enrolments') {
          return resolve({
            data: [{ id: 'e1', enrolment_number: 'ENR-2026-0001', student_id: null, certificate_issued: false, certificate_number: null }],
            error: null,
          });
        }
        if (table === 'programmes') {
          return resolve({
            data: [{ id: 'p1', code: 'CLP-CYB', name: 'Cybersecurity' }],
            error: null,
          });
        }
        if (table === 'students') {
          return resolve({
            data: state.op === 'select' ? [] : [{ id: 'stu_1' }],
            error: null,
          });
        }
        return resolve({ data: [], error: null });
      },
    };
    return chain;
  },
};

const routeMocks = {
  'next/server': nextServerMock,
  '@/lib/auth/server': realServerAuth,
  '@/types/auth': realTypesAuth,
  '@/lib/supabase/server': {
    createServerClient: async () => routeSupabaseMock,
  },
  '@/lib/supabase/fetch-all': {
    fetchAllRows: async () => ({ data: [], error: null, truncated: false }),
  },
  '@/lib/students/deduplication': compileAndLoadTs('lib/students/deduplication.ts'),
  '@/lib/students/mutations': {
    generateNextStudentNumber: async () => 'STU-2026-0001',
    updateStudentProfile: async () => {
      sideEffects.updateStudentProfile++;
      return {
        success: true,
        student: { id: 'stu_1', student_number: 'STU-2026-0001' },
        changesCount: 1,
      };
    },
    deleteStudentSafe: async (_sb, opts) => {
      sideEffects.deleteStudentSafe++;
      return {
        success: true,
        report: {
          studentId: opts.studentId,
          studentNumber: 'STU-2026-0001',
          studentName: 'Ada Lovelace',
          canDelete: true,
          dependencies: [],
        },
      };
    },
    checkStudentDependencies: async () => {
      sideEffects.checkStudentDependencies = (sideEffects.checkStudentDependencies || 0) + 1;
      return {
        studentId: 'stu_1',
        studentNumber: 'STU-2026-0001',
        studentName: 'Ada Lovelace',
        canDelete: true,
        dependencies: [],
      };
    },
    createStudentEnrolment: async () => {
      sideEffects.createStudentEnrolment++;
      return {
        success: true,
        enrolment: { id: 'enr_1', enrolment_number: 'ENR-2026-0001' },
      };
    },
    registerStudentFromEnquiry: async () => {
      sideEffects.registerStudentFromEnquiry++;
      return {
        success: true,
        student: { id: 'stu_from_enq_1', student_number: 'STU-2026-0002' },
      };
    },
  },
  '@/lib/students/queries': {
    getStudentDossier: async (id) => {
      sideEffects.getStudentDossier = (sideEffects.getStudentDossier || 0) + 1;
      return { data: { id, student_number: 'STU-2026-0001' }, error: null };
    },
  },
  '@/lib/admissions/queries': {
    getEnquiries: async () => {
      sideEffects.getEnquiries = (sideEffects.getEnquiries || 0) + 1;
      return { data: [], count: 0, error: null };
    },
    createEnquiry: async (payload) => {
      sideEffects.createEnquiry = (sideEffects.createEnquiry || 0) + 1;
      return { data: { id: 'enq_new_1', ...payload }, error: null };
    },
    getEnquiryById: async (id) => ({
      data: { id, tenant_id: 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6', status: 'NEW', email: null, notes: '' },
      error: null,
    }),
    getEnquiryHistory: async () => [],
    appendEnquiryNote: async () => {
      sideEffects.appendEnquiryNote = (sideEffects.appendEnquiryNote || 0) + 1;
      return { error: null };
    },
    updateEnquiryStatus: async () => {
      sideEffects.updateEnquiryStatus = (sideEffects.updateEnquiryStatus || 0) + 1;
      return { error: null };
    },
    checkEnquiriesDependencies: async () => [],
    bulkUpdateEnquiriesStatus: async () => ({ success: true, updatedCount: 1 }),
    deleteEnquiriesSafe: async (ids) => {
      sideEffects.deleteEnquiriesSafe++;
      return { success: true, deleted: ids, blocked: [] };
    },
  },
};

const DENIED_NON_SUPER_ADMIN_DB_ROLES = [
  ['Finance Manager', 'FINANCE_MANAGER'],
  ['Finance Staff', 'FINANCE_STAFF'],
  ['Finance Viewer', 'FINANCE_VIEWER'],
  ['Staff', 'STAFF'],
  ['Facilitator', 'FACILITATOR'],
  ['Student', 'STUDENT'],
];

async function runC328CTestSuite() {
  console.log('======================================================================');
  console.log(' CLASPTEK PHASE C328C / AUTH-47 DEC-2 RBAC REMEDIATION TEST SUITE');
  console.log('======================================================================\n');

  const studentsRoute = compileAndLoadTs('app/api/students/route.ts', routeMocks);
  const studentIdRoute = compileAndLoadTs('app/api/students/[id]/route.ts', routeMocks);
  const studentDossierRoute = compileAndLoadTs('app/api/students/[id]/dossier/route.ts', routeMocks);
  const studentCheckDepsRoute = compileAndLoadTs('app/api/students/check-dependencies/route.ts', routeMocks);
  const studentEnrolRoute = compileAndLoadTs('app/api/students/[id]/enrol/route.ts', routeMocks);
  const studentsBulkDeleteRoute = compileAndLoadTs('app/api/students/bulk-delete/route.ts', routeMocks);
  const enrolmentsBulkRoute = compileAndLoadTs('app/api/enrolments/bulk/route.ts', routeMocks);
  const enquiriesRoute = compileAndLoadTs('app/api/admissions/enquiries/route.ts', {
    ...routeMocks,
    '../../../../lib/admissions/queries': routeMocks['@/lib/admissions/queries'],
    '../../../../lib/auth/server': realServerAuth,
    '../../../../types/admissions': {},
  });
  const enquiryHistoryRoute = compileAndLoadTs('app/api/admissions/enquiries/[id]/history/route.ts', routeMocks);
  const enquiryNoteRoute = compileAndLoadTs('app/api/admissions/enquiries/[id]/note/route.ts', {
    ...routeMocks,
    '@/types/admissions': compileAndLoadTs('types/admissions.ts'),
  });
  const enquiryStatusRoute = compileAndLoadTs('app/api/admissions/enquiries/[id]/status/route.ts', {
    ...routeMocks,
    '@/types/admissions': compileAndLoadTs('types/admissions.ts'),
  });
  const enquiryRegisterRoute = compileAndLoadTs('app/api/admissions/enquiries/[id]/register-student/route.ts', routeMocks);
  const enquiriesBulkRoute = compileAndLoadTs('app/api/admissions/enquiries/bulk/route.ts', routeMocks);
  const programmesBulkRoute = compileAndLoadTs('app/api/admissions/programmes/bulk/route.ts', routeMocks);

  const testParams = Promise.resolve({ id: 'test_item_id' });
  const validStudentPayload = {
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'ada@example.org',
    phone: '08012345678',
  };

  // ─── 1. POST /api/students (Student Registration) ──────────────────────────
  console.log('--- 1. POST /api/students (Student Registration) ---');
  await it('POST /api/students: Super Admin is authorized (HTTP 201 + persists student)', async () => {
    resetSideEffects();
    setSessionByDbRole('SUPER_ADMIN');
    const res = await studentsRoute.POST(makeRequest(validStudentPayload));
    const body = await res.json();
    assert.strictEqual(res.status, 201, `Expected 201, got ${res.status}: ${JSON.stringify(body)}`);
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.student.student_number, 'STU-2026-0001');
    assert.strictEqual(sideEffects.studentsInsert, 1, 'Must insert 1 student row');
  });

  for (const [label, dbRole] of DENIED_NON_SUPER_ADMIN_DB_ROLES) {
    await it(`POST /api/students: ${label} is DENIED (HTTP 403 + zero DB writes)`, async () => {
      resetSideEffects();
      setSessionByDbRole(dbRole);
      const res = await studentsRoute.POST(makeRequest(validStudentPayload));
      assert.strictEqual(res.status, 403, `Expected HTTP 403 for ${label}, got ${res.status}`);
      assert.strictEqual(totalSideEffects(), 0, `${label} denial must trigger zero DB queries/writes`);
    });
  }

  await it('POST /api/students: Unauthenticated caller is DENIED (HTTP 401 + zero DB writes)', async () => {
    resetSideEffects();
    setSessionByDbRole(null);
    const res = await studentsRoute.POST(makeRequest(validStudentPayload));
    assert.strictEqual(res.status, 401);
    assert.strictEqual(totalSideEffects(), 0);
  });

  // ─── 2. PATCH /api/students/[id] (Student Profile Edit) ────────────────────
  console.log('\n--- 2. PATCH /api/students/[id] (Student Profile Edit) ---');
  await it('PATCH /api/students/[id]: Super Admin is authorized (HTTP 200 + updates profile)', async () => {
    resetSideEffects();
    setSessionByDbRole('SUPER_ADMIN');
    const res = await studentIdRoute.PATCH(
      makeRequest({ updates: { firstName: 'Augusta' }, reason: 'Verified correction' }),
      { params: testParams }
    );
    const body = await res.json();
    assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(body)}`);
    assert.strictEqual(sideEffects.updateStudentProfile, 1);
  });

  for (const [label, dbRole] of [['Finance Manager', 'FINANCE_MANAGER'], ['Finance Viewer', 'FINANCE_VIEWER'], ['Staff', 'STAFF']]) {
    await it(`PATCH /api/students/[id]: ${label} is DENIED (HTTP 403 + zero mutations)`, async () => {
      resetSideEffects();
      setSessionByDbRole(dbRole);
      const res = await studentIdRoute.PATCH(
        makeRequest({ updates: { firstName: 'Augusta' }, reason: 'Attempt' }),
        { params: testParams }
      );
      assert.strictEqual(res.status, 403);
      assert.strictEqual(totalSideEffects(), 0);
    });
  }

  // ─── 3. DELETE /api/students/[id] (Student Record Deletion) ────────────────
  console.log('\n--- 3. DELETE /api/students/[id] (Student Record Deletion) ---');
  await it('DELETE /api/students/[id]: Super Admin is authorized (HTTP 200 + invokes safe delete)', async () => {
    resetSideEffects();
    setSessionByDbRole('SUPER_ADMIN');
    const res = await studentIdRoute.DELETE(makeRequest({ reason: 'Duplicate record' }), { params: testParams });
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(sideEffects.deleteStudentSafe, 1);
  });

  for (const [label, dbRole] of [['Finance Manager', 'FINANCE_MANAGER'], ['Staff', 'STAFF']]) {
    await it(`DELETE /api/students/[id]: ${label} is DENIED (HTTP 403 + zero deletions)`, async () => {
      resetSideEffects();
      setSessionByDbRole(dbRole);
      const res = await studentIdRoute.DELETE(makeRequest({ reason: 'Duplicate record' }), { params: testParams });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(totalSideEffects(), 0);
    });
  }

  // ─── 4. POST /api/students/[id]/enrol (Cohort Enrolment) ───────────────────
  console.log('\n--- 4. POST /api/students/[id]/enrol (Cohort Enrolment) ---');
  await it('POST /api/students/[id]/enrol: Super Admin is authorized (HTTP 200 + creates enrolment)', async () => {
    resetSideEffects();
    setSessionByDbRole('SUPER_ADMIN');
    const res = await studentEnrolRoute.POST(
      makeRequest({ programmeId: 'prog_1', cohortId: 'coh_1' }),
      { params: testParams }
    );
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(sideEffects.createStudentEnrolment, 1);
  });

  for (const [label, dbRole] of [['Finance Manager', 'FINANCE_MANAGER'], ['Staff', 'STAFF']]) {
    await it(`POST /api/students/[id]/enrol: ${label} is DENIED (HTTP 403 + zero enrolments)`, async () => {
      resetSideEffects();
      setSessionByDbRole(dbRole);
      const res = await studentEnrolRoute.POST(
        makeRequest({ programmeId: 'prog_1', cohortId: 'coh_1' }),
        { params: testParams }
      );
      assert.strictEqual(res.status, 403);
      assert.strictEqual(totalSideEffects(), 0);
    });
  }

  // ─── 5. POST /api/students/bulk-delete (Bulk Student Deletion) ─────────────
  console.log('\n--- 5. POST /api/students/bulk-delete (Bulk Student Deletion) ---');
  await it('POST /api/students/bulk-delete: Super Admin is authorized (HTTP 200 + deletedCount=1)', async () => {
    resetSideEffects();
    setSessionByDbRole('SUPER_ADMIN');
    const res = await studentsBulkDeleteRoute.POST(makeRequest({ studentIds: ['s1'], reason: 'Cleanup' }));
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.deletedCount, 1);
    assert.strictEqual(sideEffects.deleteStudentSafe, 1);
  });

  await it('POST /api/students/bulk-delete: Finance Manager is DENIED (HTTP 403 + zero deletions)', async () => {
    resetSideEffects();
    setSessionByDbRole('FINANCE_MANAGER');
    const res = await studentsBulkDeleteRoute.POST(makeRequest({ studentIds: ['s1'], reason: 'Cleanup' }));
    assert.strictEqual(res.status, 403);
    assert.strictEqual(totalSideEffects(), 0);
  });

  // ─── 6. POST /api/enrolments/bulk (Bulk Enrolment Management) ──────────────
  console.log('\n--- 6. POST /api/enrolments/bulk (Bulk Enrolment Management) ---');
  await it('POST /api/enrolments/bulk: Super Admin is authorized (HTTP 200 + dependency report)', async () => {
    resetSideEffects();
    setSessionByDbRole('SUPER_ADMIN');
    const res = await enrolmentsBulkRoute.POST(makeRequest({ enrolmentIds: ['e1'], action: 'CHECK_DEPENDENCIES' }));
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.ok, true);
    assert(Array.isArray(body.reports) && body.reports.length === 1);
    assert.strictEqual(sideEffects.enrolmentsSelect, 1);
  });

  await it('POST /api/enrolments/bulk: Finance Manager is DENIED (HTTP 403 + zero queries)', async () => {
    resetSideEffects();
    setSessionByDbRole('FINANCE_MANAGER');
    const res = await enrolmentsBulkRoute.POST(makeRequest({ enrolmentIds: ['e1'], action: 'CHECK_DEPENDENCIES' }));
    assert.strictEqual(res.status, 403);
    assert.strictEqual(totalSideEffects(), 0);
  });

  // ─── 7. POST /api/admissions/enquiries/[id]/register-student ───────────────
  console.log('\n--- 7. POST /api/admissions/enquiries/[id]/register-student ---');
  await it('POST register-student: Super Admin is authorized (HTTP 200 + registers student)', async () => {
    resetSideEffects();
    setSessionByDbRole('SUPER_ADMIN');
    const res = await enquiryRegisterRoute.POST(makeRequest({}), { params: testParams });
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.created, true);
    assert.strictEqual(sideEffects.registerStudentFromEnquiry, 1);
  });

  await it('POST register-student: Finance Manager is DENIED (HTTP 403 + zero registrations)', async () => {
    resetSideEffects();
    setSessionByDbRole('FINANCE_MANAGER');
    const res = await enquiryRegisterRoute.POST(makeRequest({}), { params: testParams });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(totalSideEffects(), 0);
  });

  // ─── 8. POST /api/admissions/enquiries/bulk (DELETE action) ────────────────
  console.log('\n--- 8. POST /api/admissions/enquiries/bulk (DELETE action) ---');
  await it('POST enquiries/bulk (action: DELETE): Super Admin is authorized (HTTP 200 + deletedCount=1)', async () => {
    resetSideEffects();
    setSessionByDbRole('SUPER_ADMIN');
    const res = await enquiriesBulkRoute.POST(makeRequest({ action: 'DELETE', enquiryIds: ['enq_1'], reason: 'dup' }));
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.deletedCount, 1);
    assert.strictEqual(sideEffects.deleteEnquiriesSafe, 1);
  });

  await it('POST enquiries/bulk (action: DELETE): Finance Manager is DENIED (HTTP 403 + zero deletions)', async () => {
    resetSideEffects();
    setSessionByDbRole('FINANCE_MANAGER');
    const res = await enquiriesBulkRoute.POST(makeRequest({ action: 'DELETE', enquiryIds: ['enq_1'], reason: 'dup' }));
    assert.strictEqual(res.status, 403);
    assert.strictEqual(totalSideEffects(), 0);
  });

  // ─── 9. POST /api/admissions/programmes/bulk ───────────────────────────────
  console.log('\n--- 9. POST /api/admissions/programmes/bulk ---');
  await it('POST programmes/bulk: Super Admin is authorized (HTTP 200 + dependency report)', async () => {
    resetSideEffects();
    setSessionByDbRole('SUPER_ADMIN');
    const res = await programmesBulkRoute.POST(makeRequest({ programmeIds: ['p1'], action: 'CHECK_DEPENDENCIES' }));
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.ok, true);
    assert(Array.isArray(body.reports) && body.reports.length === 1);
    assert.strictEqual(sideEffects.programmesSelect, 1);
  });

  await it('POST programmes/bulk: Finance Manager is DENIED (HTTP 403 + zero queries)', async () => {
    resetSideEffects();
    setSessionByDbRole('FINANCE_MANAGER');
    const res = await programmesBulkRoute.POST(makeRequest({ programmeIds: ['p1'], action: 'CHECK_DEPENDENCIES' }));
    assert.strictEqual(res.status, 403);
    assert.strictEqual(totalSideEffects(), 0);
  });

  // ─── 10. DEC-2 STUDENT DIRECTORY READ AUTHORIZATION ────────────────────────
  console.log('\n--- 10. DEC-2 Student Directory Read Scope (Super Admin Only) ---');
  await it('GET /api/students: Super Admin is authorized (HTTP 200 + executes tenant-scoped read)', async () => {
    resetSideEffects();
    setSessionByDbRole('SUPER_ADMIN');
    const res = await studentsRoute.GET(makeRequest({}, 'http://localhost/api/students'));
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.success, true);
    assert.strictEqual(sideEffects.studentsSelect, 1);
  });

  for (const [label, dbRole] of DENIED_NON_SUPER_ADMIN_DB_ROLES) {
    await it(`GET /api/students: ${label} is DENIED per DEC-2 (HTTP 403 + zero student reads)`, async () => {
      resetSideEffects();
      setSessionByDbRole(dbRole);
      const res = await studentsRoute.GET(makeRequest({}, 'http://localhost/api/students'));
      assert.strictEqual(res.status, 403, `DEC-2 requires HTTP 403 for ${label} on GET /api/students`);
      assert.strictEqual(totalSideEffects(), 0);
    });
  }

  // ─── 10B. FR-05B FULL DEC-2 STUDENTS & ENQUIRIES 7-ROLE MATRIX ─────────────
  console.log('\n--- 10B. FR-05B Full DEC-2 Students & Enquiries Matrix (All 7 Roles) ---');
  const dec2MatrixChecks = [
    ['GET /api/students/[id]', () => studentIdRoute.GET(makeRequest({}, 'http://localhost/api/students/stu_1'), { params: testParams })],
    ['GET /api/students/[id]/dossier', () => studentDossierRoute.GET(makeRequest({}, 'http://localhost/api/students/stu_1/dossier'), { params: testParams })],
    ['POST /api/students/check-dependencies', () => studentCheckDepsRoute.POST(makeRequest({ studentIds: ['stu_1'] }, 'http://localhost/api/students/check-dependencies'))],
    ['GET /api/admissions/enquiries', () => enquiriesRoute.GET(makeRequest({}, 'http://localhost/api/admissions/enquiries'))],
    ['POST /api/admissions/enquiries', () => enquiriesRoute.POST(makeRequest({ student_name: 'Ada Lovelace', phone: '08012345678' }, 'http://localhost/api/admissions/enquiries'))],
    ['GET /api/admissions/enquiries/[id]/history', () => enquiryHistoryRoute.GET(makeRequest({}, 'http://localhost/api/admissions/enquiries/enq_1/history'), { params: testParams })],
    ['POST /api/admissions/enquiries/[id]/note', () => enquiryNoteRoute.POST(makeRequest({ note: 'Follow up call' }, 'http://localhost/api/admissions/enquiries/enq_1/note'), { params: testParams })],
    ['PATCH /api/admissions/enquiries/[id]/status', () => enquiryStatusRoute.PATCH(makeRequest({ status: 'CONTACTED' }, 'http://localhost/api/admissions/enquiries/enq_1/status'), { params: testParams })],
  ];

  for (const [label, invoke] of dec2MatrixChecks) {
    await it(`${label}: Super Admin allowed (200/201); ALL 6 non-Super-Admin roles (incl. Finance Manager) denied (403 + zero side effects)`, async () => {
      resetSideEffects();
      setSessionByDbRole('SUPER_ADMIN');
      const okRes = await invoke();
      assert(okRes.status === 200 || okRes.status === 201, `Expected 200/201 for Super Admin on ${label}, got ${okRes.status}`);

      for (const [roleLabel, dbRole] of DENIED_NON_SUPER_ADMIN_DB_ROLES) {
        resetSideEffects();
        setSessionByDbRole(dbRole);
        const deniedRes = await invoke();
        assert.strictEqual(deniedRes.status, 403, `DEC-2 requires HTTP 403 for ${roleLabel} on ${label}, got ${deniedRes.status}`);
        assert.strictEqual(totalSideEffects(), 0, `Zero side effects permitted for ${roleLabel} on ${label}`);
      }
    });
  }

  // ─── 11. STRICT 7-ROLE MEMBERSHIP-AUTHORITATIVE CONTRACT & ALIAS REJECTION ─
  console.log('\n--- 11. Strict 7-Role Membership-Authoritative Contract & Alias Rejection ---');
  const expectedSevenRoles = [
    ['SUPER_ADMIN', 'Super Admin'],
    ['FINANCE_MANAGER', 'Finance Manager'],
    ['FINANCE_STAFF', 'Finance Staff'],
    ['FINANCE_VIEWER', 'Finance Viewer'],
    ['STAFF', 'Staff'],
    ['FACILITATOR', 'Facilitator'],
    ['STUDENT', 'Student'],
  ];

  for (const [dbCode, canonicalDisplay] of expectedSevenRoles) {
    await it(`Canonical role ${dbCode} resolves strictly to "${canonicalDisplay}" across types/auth.ts and lib/auth/server.ts`, async () => {
      assert.strictEqual(realServerAuth.resolveCanonicalRole(dbCode), canonicalDisplay);
      assert.deepStrictEqual(realTypesAuth.resolveCanonicalRoleToDbRole(canonicalDisplay), {
        role: canonicalDisplay,
        dbRole: dbCode,
      });
      const resolvedMem = realServerAuth.resolveAuthoritativeMembership([
        { tenant_id: 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6', role: dbCode, status: 'active' },
      ]);
      assert.deepStrictEqual(resolvedMem, {
        role: canonicalDisplay,
        tenantId: 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6',
      });
    });
  }

  for (const legacyAlias of ['ADMIN', 'ADMINISTRATOR', 'OWNER', 'ROOT', 'MANAGER', '']) {
    await it(`Unsupported legacy alias "${legacyAlias || '(empty)'}" is rejected fail-closed and NEVER gains Super Admin or Staff privileges`, async () => {
      assert.strictEqual(realServerAuth.resolveCanonicalRole(legacyAlias), null);
      assert.strictEqual(realTypesAuth.resolveCanonicalRoleToDbRole(legacyAlias), null);
      assert.strictEqual(
        realServerAuth.resolveAuthoritativeMembership([
          { tenant_id: 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6', role: legacyAlias, status: 'active' },
        ]),
        null
      );
      setSessionByDbRole(legacyAlias);
      const sess = await realServerAuth.getAuthoritativeSession();
      assert.strictEqual(sess, null, `getAuthoritativeSession must fail closed for "${legacyAlias}"`);
      assert.strictEqual(realServerAuth.normalizeRole(legacyAlias), 'Student');
    });
  }

  // ─── 12. C320 SECURITY FILE PROVENANCE & INVARIANT RECONCILIATION ──────────
  console.log('\n--- 12. C320 Security File Provenance & Invariant Reconciliation ---');
  const untouchedC320Files = [
    { file: 'app/api/intelligence/overview/route.ts', c320Sha1: 'ffcceeae8a7ffa97e911bb9585305122ce947852' },
    { file: 'app/dashboard/DashboardClient.tsx', c320Sha1: 'c87b15630285cd723e5cb282a2403cf6af037c9d' },
    { file: 'app/reset-password/page.tsx', c320Sha1: 'cbdf6b701854ebbf96db4d92f824e77657cd7c39' },
  ];

  for (const { file, c320Sha1 } of untouchedC320Files) {
    await it(`Untouched C320 file "${file}" matches original C320 Git blob SHA-1`, () => {
      const actualSha1 = gitBlobSha1(file);
      assert.strictEqual(actualSha1, c320Sha1, `Blob SHA-1 mismatch for ${file}`);
    });
  }

  // Reconcile the 2 files modified by explicitly authorized subsequent security/functional commits
  const authorizedEvolvedC320Files = [
    {
      file: 'lib/auth/context.tsx',
      c320BaseSha1: 'adf139d293296cb25a12f9f0232e3b3c6a731a01',
      authorizedCommit: 'c4c933eb5dffdcabcbfc726ef70702cb44db7e5d',
      authorizedSha1: '0d1c81773aa58b467026f3cdbbe0f89737a62627',
      verifyInvariants: (src) => {
        const execSrc = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
        assert(execSrc.includes('resolveClientMembershipFailClosed'), 'Must preserve H10C multi-tenant fail-closed membership resolver');
        assert(!execSrc.includes('user_metadata?.role') && !execSrc.includes('app_metadata?.role'), 'Must preserve C320 zero-metadata role invariant');
        assert(!execSrc.includes('.maybeSingle()'), 'Must preserve H10C elimination of multi-tenant maybeSingle failure');
      },
    },
    {
      file: 'proxy.ts',
      c320BaseSha1: 'c48ecf97aaeeb0c5451ac01665cdfeabaee13bcb',
      authorizedCommit: 'a3ec73bc2463b79ae56e9fb45685e55cf26a99ab',
      authorizedSha1: '1f81ce9d00fe31346f695199e7e6ac9cbae29b00',
      verifyInvariants: (src) => {
        assert(src.includes("'/reset-password'"), 'Must preserve C320 public recovery route exemption');
        assert(src.includes("'/login'"), 'Must preserve C320 unauthenticated login redirect');
        assert(src.includes("pathname === '/'"), 'Must preserve FR-01 F-06 authenticated root redirect to /dashboard');
        assert(src.includes('supabaseResponse.cookies.getAll()'), 'Must preserve refreshed auth cookies across root redirect');
      },
    },
  ];

  // Detect whether Git object store is reachable (outside worktree sandbox) to verify ancestry directly
  const gitProbe = spawnSync('git', ['rev-parse', 'origin/main'], { cwd: ROOT, encoding: 'utf8' });
  const gitReachable = gitProbe.status === 0;

  for (const item of authorizedEvolvedC320Files) {
    await it(`Evolved C320 file "${item.file}" reconciles C320 base (${item.c320BaseSha1.slice(0, 8)}), authorized commit ${item.authorizedCommit.slice(0, 8)}, and security invariants`, () => {
      const actualSha1 = gitBlobSha1(item.file);
      assert.strictEqual(
        actualSha1,
        item.authorizedSha1,
        `Unexpected unauthorized modification of ${item.file}: expected ${item.authorizedSha1}, got ${actualSha1}`
      );
      const src = fs.readFileSync(path.join(ROOT, item.file), 'utf8');
      item.verifyInvariants(src);

      if (gitReachable) {
        const originMainBlob = spawnSync('git', ['rev-parse', `origin/main:${item.file}`], {
          cwd: ROOT,
          encoding: 'utf8',
        }).stdout.trim();
        assert.strictEqual(
          originMainBlob,
          item.c320BaseSha1,
          `origin/main baseline for ${item.file} must match C320 SHA-1`
        );
        const commitBlob = spawnSync('git', ['rev-parse', `${item.authorizedCommit}:${item.file}`], {
          cwd: ROOT,
          encoding: 'utf8',
        }).stdout.trim();
        assert.strictEqual(
          commitBlob,
          item.authorizedSha1,
          `Authorized commit ${item.authorizedCommit} must account for current blob of ${item.file}`
        );
      }
    });
  }

  console.log('\n======================================================================');
  console.log(`TOTAL PHASE C328C TESTS: ${totalPassed + totalFailed}`);
  console.log(`PASSED: ${totalPassed}`);
  console.log(`FAILED: ${totalFailed}`);
  console.log('======================================================================\n');

  if (totalFailed > 0) {
    process.exit(1);
  }
}

runC328CTestSuite().catch((err) => {
  console.error('Test harness exception:', err);
  process.exit(1);
});
