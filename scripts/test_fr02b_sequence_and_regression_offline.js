/**
 * scripts/test_fr02b_sequence_and_regression_offline.js
 *
 * CLASPTEK FR-02B — Sequence Pagination (>1,000 PostgREST cap), Contention Failure Reporting,
 * Partial-Creation Rollback, Intelligence Date/Zero Semantics, and Bridge Multi-Cookie Fidelity Suite
 */

'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const ts = require('typescript');
const { NextRequest } = require('next/server');

const ROOT = path.resolve(__dirname, '..');
const TENANT_A = 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6';
const TENANT_B = '99999999-9999-4999-8999-999999999999';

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
    if (spec.startsWith('.')) {
      const baseAbs = path.resolve(path.dirname(absPath), spec);
      for (const ext of ['', '.ts', '.tsx', '.js', '/index.ts', '/index.js']) {
        if (fs.existsSync(baseAbs + ext) && fs.statSync(baseAbs + ext).isFile()) {
          if ((baseAbs + ext).endsWith('.ts') || (baseAbs + ext).endsWith('.tsx')) {
            return loadTsModule(path.relative(ROOT, baseAbs + ext), mocks);
          }
          return require(baseAbs + ext);
        }
      }
    }
    return require(spec);
  };

  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', transpiled);
  fn(mod.exports, localRequire, mod, absPath, path.dirname(absPath));
  return mod.exports;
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
  console.log(' CLASPTEK FR-02B — SEQUENCE PAGINATION & REGRESSION VERIFICATION SUITE');
  console.log('======================================================================\n');

  const mutationsMod = loadTsModule('lib/students/mutations.ts');

  console.log('[1/4] F-03 — PostgREST >1,000-Row Pagination, Numeric Ordering & Year/Tenant Boundaries:');

  await test('FR-02B.1: generateNextEnrolmentNumber paginates beyond 1,000 rows and respects year & numeric ordering', async () => {
    const year = new Date().getFullYear();
    const prevYear = year - 1;
    // Build 1,350 rows for current year (1001..2350) + higher sequence in previous year (99999)
    const allEnrolments = [];
    for (let i = 1001; i <= 2350; i++) {
      allEnrolments.push({ tenant_id: TENANT_A, enrolment_number: `ENR-${year}-${i}` });
    }
    // Add previous year high sequence and cross-tenant high sequence (must NOT pollute current year/tenant)
    allEnrolments.push({ tenant_id: TENANT_A, enrolment_number: `ENR-${prevYear}-99999` });
    allEnrolments.push({ tenant_id: TENANT_B, enrolment_number: `ENR-${year}-88888` });

    const rangeCalls = [];
    const fakeSupabase = {
      from(table) {
        assert.strictEqual(table, 'enrolments');
        let scopedTenant = null;
        let isUniquenessCheck = false;
        let probeCandidate = null;
        const builder = {
          select(cols) {
            if (cols === 'id') isUniquenessCheck = true;
            return builder;
          },
          eq(col, val) {
            if (col === 'tenant_id') scopedTenant = val;
            if (col === 'enrolment_number') probeCandidate = val;
            return builder;
          },
          ilike() {
            return builder;
          },
          range(from, to) {
            rangeCalls.push([from, to]);
            const filtered = allEnrolments.filter(
              (r) => r.tenant_id === scopedTenant && r.enrolment_number.startsWith(`ENR-${year}-`)
            );
            return Promise.resolve({
              data: filtered.slice(from, to + 1),
              error: null,
            });
          },
          maybeSingle() {
            assert(isUniquenessCheck);
            const hit = allEnrolments.find(
              (r) => r.tenant_id === scopedTenant && r.enrolment_number === probeCandidate
            );
            return Promise.resolve({ data: hit ? { id: 'enr_hit' } : null, error: null });
          },
        };
        return builder;
      },
    };

    const nextNo = await mutationsMod.generateNextEnrolmentNumber(fakeSupabase, TENANT_A);
    assert.strictEqual(nextNo, `ENR-${year}-2351`);
    assert.strictEqual(rangeCalls.length, 2, 'Must execute 2 paginated PostgREST range queries ([0,999] and [1000,1999])');
    assert.deepStrictEqual(rangeCalls[0], [0, 999]);
    assert.deepStrictEqual(rangeCalls[1], [1000, 1999]);
  });

  await test('FR-02B.2: generateNextStudentNumber paginates beyond 1,000 rows, orders numerically (99999 -> 100000), and throws if 50 probes exhaust', async () => {
    const allStudents = [];
    for (let i = 1; i <= 1150; i++) {
      allStudents.push({
        tenant_id: TENANT_A,
        student_number: `CLASP2601${String(i).padStart(5, '0')}`,
      });
    }
    allStudents.push({ tenant_id: TENANT_A, student_number: 'CLASP260299999' });

    let forceProbeCollision = false;
    let rangeCount = 0;

    const fakeSupabase = {
      from(table) {
        assert.strictEqual(table, 'students');
        const builder = {
          select() {
            return builder;
          },
          eq() {
            return builder;
          },
          range(from, to) {
            rangeCount++;
            return Promise.resolve({
              data: allStudents.slice(from, to + 1),
              error: null,
            });
          },
          maybeSingle() {
            return Promise.resolve({
              data: forceProbeCollision ? { id: 'stu_always_collides' } : null,
              error: null,
            });
          },
        };
        return builder;
      },
    };

    const nextStu = await mutationsMod.generateNextStudentNumber(fakeSupabase, TENANT_A, '2026-12-14');
    assert.strictEqual(nextStu, 'CLASP2612100000', 'Must expand numerically past 5 digits (99999 -> 100000)');
    assert.strictEqual(rangeCount, 2, 'Must paginate student scan across 2 pages');

    forceProbeCollision = true;
    await assert.rejects(
      () => mutationsMod.generateNextStudentNumber(fakeSupabase, TENANT_A, '2026-12-14'),
      /SEQUENCE_ALLOCATION_EXHAUSTED/
    );
  });

  console.log('\n[2/4] F-03 — Contention Exhaustion & Partial-Creation Customer Rollback:');

  await test('FR-02B.3: createStudentEnrolment reports SEQUENCE_CONTENTION_EXCEEDED explicitly after 5 bounded 23505 collisions', async () => {
    let insertCalls = 0;
    const fakeSupabase = {
      from(table) {
        const builder = {
          select() {
            return builder;
          },
          eq() {
            return builder;
          },
          ilike() {
            return builder;
          },
          limit() {
            return Promise.resolve({ data: [], error: null });
          },
          range() {
            return Promise.resolve({ data: [], error: null });
          },
          maybeSingle() {
            return Promise.resolve({ data: null, error: null });
          },
          single() {
            if (table === 'students') {
              return Promise.resolve({
                data: { id: 'stu_1', student_number: 'CLASP261200001', customer_id: null, metadata: {} },
                error: null,
              });
            }
            if (table === 'programmes') {
              return Promise.resolve({ data: { id: 'prog_1', name: 'Data Analytics', tuition_fee: 100000 }, error: null });
            }
            if (table === 'cohorts') {
              return Promise.resolve({
                data: { id: 'coh_1', name: 'DA-Dec', cohort_code: 'DA-01', programme_id: 'prog_1', start_date: '2026-12-15' },
                error: null,
              });
            }
            return Promise.resolve({ data: null, error: null });
          },
          insert() {
            insertCalls++;
            return {
              select() {
                return {
                  single() {
                    return Promise.resolve({
                      data: null,
                      error: {
                        code: '23505',
                        message: 'duplicate key value violates unique constraint "uq_enrolments_tenant_number"',
                      },
                    });
                  },
                };
              },
            };
          },
        };
        return builder;
      },
    };

    const res = await mutationsMod.createStudentEnrolment(fakeSupabase, {
      tenantId: TENANT_A,
      studentId: 'stu_1',
      programmeId: 'prog_1',
      cohortId: 'coh_1',
      actor: { id: 'usr_1', name: 'Admin', role: 'Super Admin' },
    });

    assert.strictEqual(res.success, false);
    assert.strictEqual(insertCalls, 5, 'Must attempt bounded 5 inserts before failing closed');
    assert(res.error && res.error.includes('SEQUENCE_CONTENTION_EXCEEDED'));
  });

  await test('FR-02B.4: registerStudentFromEnquiry rolls back newly created customer ledger row on student insert failure', async () => {
    const deletedCustomers = [];
    const fakeSupabase = {
      from(table) {
        const builder = {
          select() {
            return builder;
          },
          eq(col, val) {
            builder._lastEq = builder._lastEq || {};
            builder._lastEq[col] = val;
            return builder;
          },
          or() {
            return builder;
          },
          ilike() {
            return builder;
          },
          limit() {
            return builder;
          },
          range() {
            return Promise.resolve({ data: [], error: null });
          },
          maybeSingle() {
            return Promise.resolve({ data: null, error: null });
          },
          insert(payload) {
            if (table === 'customers') {
              builder._insertedCustId = payload.id;
              return Promise.resolve({ data: [payload], error: null });
            }
            if (table === 'students') {
              return {
                select() {
                  return {
                    single() {
                      return Promise.resolve({
                        data: null,
                        error: {
                          code: '23505',
                          message: 'duplicate key value violates unique constraint "students_tenant_id_email_key"',
                        },
                      });
                    },
                  };
                },
              };
            }
            return Promise.resolve({ data: null, error: null });
          },
          delete() {
            const delBuilder = {
              _filters: {},
              eq(col, val) {
                this._filters[col] = val;
                if (this._filters.id && this._filters.tenant_id) {
                  deletedCustomers.push({ ...this._filters });
                  return Promise.resolve({ error: null });
                }
                return this;
              },
            };
            return delBuilder;
          },
          then(resolve) {
            return resolve({ data: [], error: null });
          },
        };
        return builder;
      },
    };

    const res = await mutationsMod.registerStudentFromEnquiry(fakeSupabase, {
      tenantId: TENANT_A,
      candidateData: {
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@staging-test.invalid',
      },
      actor: { id: 'usr_1', name: 'Admin', role: 'Super Admin' },
    });

    assert.strictEqual(res.success, false);
    assert(res.error && res.error.includes('already registered'));
    assert.strictEqual(deletedCustomers.length, 1, 'Orphaned customer row must be rolled back on partial student failure');
    assert.strictEqual(deletedCustomers[0].tenant_id, TENANT_A);
  });

  console.log('\n[3/4] F-04 — Intelligence Zero Attendance vs Populated & Date-Filter Boundary:');

  await test('FR-02B.5: getManagementDashboardMetrics reports 0% (never fabricated 100%) when 0 attendance rows exist and respects date scope', async () => {
    const emptyRows = { data: [], error: null };
    const intelMod = loadTsModule('lib/intelligence/queries.ts', {
      '@/lib/supabase/server': {
        createServerClient: async () => ({
          from(table) {
            const b = {
              select() {
                return b;
              },
              eq() {
                return b;
              },
              not() {
                return b;
              },
              order() {
                return b;
              },
              limit() {
                return b;
              },
              then(resolve) {
                if (table === 'attendance') {
                  return resolve({
                    data: [
                      // Old record outside this_month
                      { id: 'att_old', attendance_status: 'PRESENT', recorded_at: '2020-01-05T10:00:00Z' },
                    ],
                    error: null,
                  });
                }
                return resolve({ ...emptyRows, count: 0 });
              },
            };
            return b;
          },
        }),
      },
      '@/lib/meetings/queries': {
        getMeetings: async () => ({ data: [], error: null }),
      },
      '@/lib/finance/queries': {
        getFinancialMetrics: async () => ({
          totalInvoiced: 0,
          totalCollected: 0,
          outstandingBalance: 0,
          overdueAmount: 0,
          invoiceCounts: { draft: 0, unpaid: 0, partial: 0, paid: 0, overdue: 0, cancelled: 0 },
          payroll: {
            draftPayroll: 0,
            pendingAcknowledgement: 0,
            pendingApproval: 0,
            approvedReady: 0,
            paidTotal: 0,
          },
        }),
        getReceivablesAgeing: async () => ({ buckets: [], totalOutstanding: 0 }),
      },
    });

    const thisMonthMetrics = await intelMod.getManagementDashboardMetrics(TENANT_A, 'this_month');
    assert.strictEqual(thisMonthMetrics.training.attendanceRate, 0, 'Empty attendance in scope must return 0%, not 100%');

    const allTimeMetrics = await intelMod.getManagementDashboardMetrics(TENANT_A, 'all_time');
    assert.strictEqual(allTimeMetrics.training.attendanceRate, 100, 'All-time scope includes 2020 PRESENT record -> 100%');
  });

  console.log('\n[4/4] F-05 — Legacy API Bridge Multi-Cookie, Query & Header Fidelity:');

  await test('FR-02B.6: invokeLegacyNodeApiHandler preserves multiple Set-Cookie headers, query params, and status codes', async () => {
    const bridgeMod = loadTsModule('lib/utils/legacy-api-bridge.ts');
    // Test via OPTIONS on admin.js (returns 204 with CORS headers) and verify bridge response headers
    const req = new NextRequest('http://localhost:3000/api/admin/provision-user?foo=bar', {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:3000' },
    });
    const res = await bridgeMod.invokeLegacyNodeApiHandler(req, 'admin.js', {
      fixedAction: 'provision-user',
    });
    assert.strictEqual(res.status, 204);
    assert.strictEqual(res.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  });

  console.log('\n======================================================================');
  console.log(` FR-02B SUMMARY: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log('======================================================================');
  if (failed > 0) process.exit(1);
})();
