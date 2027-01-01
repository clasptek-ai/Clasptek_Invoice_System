'use strict';

/**
 * scripts/test_prod_ops_01a_cohort_schema_offline.js
 * Executable regression suite verifying PROD-OPS-01A against the
 * verified Production schema (public.cohorts: 13 cols, NO metadata;
 * public.personnel: full_name, NO name).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const ROOT = path.resolve(__dirname, '..');
const repoRequire = createRequire(
  fs.existsSync(path.join(ROOT, 'node_modules/typescript'))
    ? path.join(ROOT, 'package.json')
    : 'C:/SOFTWARE AND APPLICATION/Clasptek_Invoice_HOTFIX_GOOGLE_AUTH/package.json'
);
const ts = repoRequire('typescript');

const PROD_COHORTS_COLS = new Set([
  'id', 'tenant_id', 'programme_id', 'lead_facilitator_id', 'cohort_code',
  'name', 'start_date', 'end_date', 'delivery_mode', 'capacity',
  'status', 'created_at', 'updated_at',
]);

const PROD_PERSONNEL_COLS = new Set([
  'id', 'tenant_id', 'user_id', 'full_name', 'employee_id', 'employment_status',
]);

function makeMockSupabase(fixtures) {
  function buildQuery(table) {
    let selectedCols = [];
    let filters = [];
    const q = {
      select(cols) {
        selectedCols = String(cols).split(',').map((s) => s.trim()).filter(Boolean);
        if (table === 'cohorts') {
          for (const col of selectedCols) {
            if (!PROD_COHORTS_COLS.has(col)) {
              return {
                order() { return this; },
                eq() { return this; },
                then(res) { return res({ data: null, error: { message: `column cohorts.${col} does not exist` } }); },
              };
            }
          }
        }
        if (table === 'personnel') {
          for (const col of selectedCols) {
            if (!PROD_PERSONNEL_COLS.has(col)) {
              return {
                order() { return this; },
                eq() { return this; },
                then(res) { return res({ data: null, error: { message: `column personnel.${col} does not exist` } }); },
              };
            }
          }
        }
        return q;
      },
      eq(col, val) {
        filters.push([col, val]);
        return q;
      },
      order() { return q; },
      then(resolve) {
        if (fixtures.forceError && fixtures.forceError[table]) {
          return resolve({ data: null, error: { message: fixtures.forceError[table] } });
        }
        let rows = (fixtures[table] || []).slice();
        for (const [c, v] of filters) {
          rows = rows.filter((r) => r[c] === v);
        }
        return resolve({ data: rows, error: null });
      },
    };
    return q;
  }
  return { from: (t) => buildQuery(t) };
}

function loadQueriesModule(mockSupabase, mockSession, mockPersonnel) {
  const fullPath = path.join(ROOT, 'lib/training/queries.ts');
  const src = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: fullPath,
  }).outputText;
  const mod = { exports: {} };
  const customRequire = (id) => {
    if (id === '@/lib/supabase/server') return { createServerClient: async () => mockSupabase };
    if (id === '@/lib/auth/server') return { getAuthoritativeSession: async () => mockSession };
    if (id === '@/lib/ess/queries') return { getAuthoritativePersonnel: async () => mockPersonnel };
    if (id === '@/lib/finance/queries') return { recordFinanceAuditLog: async () => {} };
    return require(id);
  };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', transpiled);
  fn(customRequire, mod, mod.exports, fullPath, path.dirname(fullPath));
  return mod.exports;
}

const baseFixtures = {
  cohorts: [
    {
      id: 'coh_1',
      tenant_id: 't1',
      programme_id: 'prog_1',
      lead_facilitator_id: 'pers_1',
      cohort_code: 'COH-2027-01',
      name: 'Cohort Alpha',
      start_date: '2027-01-10',
      status: 'active',
      created_at: '2027-01-01T00:00:00Z',
    },
    {
      id: 'coh_2',
      tenant_id: 't1',
      programme_id: 'prog_1',
      lead_facilitator_id: null,
      cohort_code: 'COH-2027-02',
      name: 'Cohort Unassigned',
      start_date: '2027-01-05',
      status: 'planned',
      created_at: '2027-01-01T00:00:00Z',
    },
  ],
  programmes: [{ id: 'prog_1', name: 'Data Analytics' }],
  personnel: [{ id: 'pers_1', full_name: 'Jane Facilitator' }],
  facilitator_reports: [
    {
      id: 'rep_1',
      tenant_id: 't1',
      cohort_id: 'coh_1',
      session_id: 'sess_1',
      facilitator_id: 'pers_1',
      report_date: '2027-01-11',
      session_summary: 'Summary',
    },
  ],
};

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

(async () => {
  await test('1. getTrainingCohorts uses canonical cohort_code & full_name and handles unassigned facilitator', async () => {
    const q = loadQueriesModule(makeMockSupabase(baseFixtures), { role: 'Super Admin', tenantId: 't1' }, null);
    const res = await q.getTrainingCohorts();
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.data.length, 2);
    assert.strictEqual(res.data[0].cohortCode, 'COH-2027-01');
    assert.strictEqual(res.data[0].leadFacilitatorName, 'Jane Facilitator');
    assert.strictEqual(res.data[1].leadFacilitatorName, 'Unassigned');
  });

  await test('2. getTrainingCohorts restricts Facilitator to assigned lead_facilitator_id', async () => {
    const q = loadQueriesModule(
      makeMockSupabase(baseFixtures),
      { role: 'Facilitator', tenantId: 't1' },
      { personnel: { id: 'pers_1' } }
    );
    const res = await q.getTrainingCohorts();
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.data.length, 1);
    assert.strictEqual(res.data[0].id, 'coh_1');
  });

  await test('3. getTrainingCohorts denies Staff and Student with empty array', async () => {
    const qStaff = loadQueriesModule(makeMockSupabase(baseFixtures), { role: 'Staff', tenantId: 't1' }, null);
    const qStudent = loadQueriesModule(makeMockSupabase(baseFixtures), { role: 'Student', tenantId: 't1' }, null);
    assert.deepStrictEqual((await qStaff.getTrainingCohorts()).data, []);
    assert.deepStrictEqual((await qStudent.getTrainingCohorts()).data, []);
  });

  await test('4. getTrainingCohorts handles legitimate empty results cleanly', async () => {
    const q = loadQueriesModule(makeMockSupabase({ ...baseFixtures, cohorts: [] }), { role: 'Super Admin', tenantId: 't1' }, null);
    const res = await q.getTrainingCohorts();
    assert.strictEqual(res.error, null);
    assert.deepStrictEqual(res.data, []);
  });

  await test('5. getTrainingCohorts surfaces database error cleanly', async () => {
    const q = loadQueriesModule(
      makeMockSupabase({ ...baseFixtures, forceError: { cohorts: 'db timeout' } }),
      { role: 'Super Admin', tenantId: 't1' },
      null
    );
    const res = await q.getTrainingCohorts();
    assert.deepStrictEqual(res.data, []);
    assert.strictEqual(res.error, 'db timeout');
  });

  await test('6. getFacilitatorReports uses canonical cohort_code & full_name', async () => {
    const q = loadQueriesModule(makeMockSupabase(baseFixtures), { role: 'Super Admin', tenantId: 't1' }, null);
    const res = await q.getFacilitatorReports();
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.data.length, 1);
    assert.strictEqual(res.data[0].cohortCode, 'COH-2027-01');
    assert.strictEqual(res.data[0].facilitatorName, 'Jane Facilitator');
  });

  await test('7. Zero remaining cohorts.metadata or personnel.name selections in queries.ts', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib/training/queries.ts'), 'utf8');
    assert(!src.includes("from('cohorts').select('id, name, programme_id, metadata')"));
    assert(!src.includes("metadata, start_date, cohort_code"));
    assert(!src.includes("select('id, name, first_name, last_name')"));
  });

  console.log(`\nPROD_OPS_01A_TEST_SUMMARY|PASSED=${passed}|FAILED=0|TOTAL=${passed}`);
})().catch((e) => {
  console.error('TEST_FAIL:', e.message);
  process.exit(1);
});
