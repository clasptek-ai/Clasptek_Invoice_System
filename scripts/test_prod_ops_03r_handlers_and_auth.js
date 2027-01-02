'use strict';

/**
 * scripts/test_prod_ops_03r_handlers_and_auth.js
 * Executable runtime handler tests invoking the actual transpiled GET & PATCH
 * handlers for /api/enrolments/[id] and /api/admissions/cohorts/[id].
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');

function makeNextResponseMock() {
  return {
    json(body, init) {
      return {
        status: (init && init.status) || 200,
        body,
        async json() { return body; },
      };
    },
  };
}

function makeMockSupabase(db) {
  function query(table) {
    let op = 'select';
    let payload = null;
    const filters = [];
    const q = {
      select() { return q; },
      update(vals) { op = 'update'; payload = vals; return q; },
      eq(col, val) { filters.push([col, val]); return q; },
      async maybeSingle() {
        let rows = (db[table] || []).filter((r) => filters.every(([c, v]) => r[c] === v));
        if (op === 'select') {
          return { data: rows[0] ? { ...rows[0] } : null, error: null };
        }
        if (op === 'update') {
          if (rows.length === 0) return { data: null, error: null };
          const target = rows[0];
          Object.assign(target, payload);
          return { data: { ...target }, error: null };
        }
        return { data: null, error: null };
      },
    };
    return q;
  }
  return { from: (t) => query(t) };
}

function loadRoute(relPath, getSession, getSupabase) {
  const fullPath = path.join(ROOT, relPath);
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
    if (id === 'next/server') return { NextResponse: makeNextResponseMock() };
    if (id === '@/lib/auth/server') return { getAuthoritativeSession: getSession };
    if (id === '@/lib/supabase/server') return { createServerClient: getSupabase };
    return require(id);
  };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', transpiled);
  fn(customRequire, mod, mod.exports, fullPath, path.dirname(fullPath));
  return mod.exports;
}

function req(body) {
  return { async json() { return body; } };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

(async () => {
  const makeDb = () => ({
    enrolments: [
      { id: 'enr_1', tenant_id: 'tA', status: 'ACTIVE', cohort_id: 'coh_1', agreed_tuition_fee: 100000 },
      { id: 'enr_2', tenant_id: 'tB', status: 'ACTIVE', cohort_id: 'coh_B', agreed_tuition_fee: 100000 },
    ],
    cohorts: [
      { id: 'coh_1', tenant_id: 'tA', programme_id: 'prog_1', lead_facilitator_id: 'pers_1', cohort_code: 'C-01', name: 'Alpha', start_date: '2027-01-10', end_date: '2027-02-10', delivery_mode: 'ONLINE', capacity: 25, status: 'UPCOMING', programmes: { name: 'Data' }, personnel: { full_name: 'Jane Doe' } },
      { id: 'coh_unassigned', tenant_id: 'tA', programme_id: 'prog_1', lead_facilitator_id: null, cohort_code: 'C-02', name: 'Beta', start_date: '2027-01-10', end_date: '2027-02-10', delivery_mode: 'IN_PERSON', capacity: 20, status: 'UPCOMING', programmes: { name: 'Data' }, personnel: null },
      { id: 'coh_broken_fac', tenant_id: 'tA', programme_id: 'prog_1', lead_facilitator_id: 'pers_missing', cohort_code: 'C-03', name: 'Gamma', start_date: '2027-01-10', end_date: '2027-02-10', delivery_mode: 'HYBRID', capacity: 20, status: 'UPCOMING', programmes: { name: 'Data' }, personnel: null },
      { id: 'coh_B', tenant_id: 'tB', programme_id: 'prog_B', lead_facilitator_id: null, cohort_code: 'CB-01', name: 'Other Tenant', start_date: '2027-01-10', end_date: '2027-02-10', delivery_mode: 'ONLINE', capacity: 15, status: 'UPCOMING' },
    ],
    programmes: [{ id: 'prog_1', tenant_id: 'tA' }],
    personnel: [{ id: 'pers_1', tenant_id: 'tA', full_name: 'Jane Doe' }],
  });

  // 1. Unauthenticated rejected (401)
  await test('1. Both PATCH routes reject unauthenticated callers (401)', async () => {
    const db = makeDb();
    const enr = loadRoute('app/api/enrolments/[id]/route.ts', async () => null, async () => makeMockSupabase(db));
    const coh = loadRoute('app/api/admissions/cohorts/[id]/route.ts', async () => null, async () => makeMockSupabase(db));
    assert.strictEqual((await enr.PATCH(req({ status: 'COMPLETED' }), { params: Promise.resolve({ id: 'enr_1' }) })).status, 401);
    assert.strictEqual((await coh.PATCH(req({ name: 'X' }), { params: Promise.resolve({ id: 'coh_1' }) })).status, 401);
  });

  // 2. Non-Super-Admin roles (incl. Finance Manager!) denied (403) on BOTH PATCH routes
  for (const role of ['Finance Manager', 'Finance Staff', 'Finance Viewer', 'Staff', 'Facilitator', 'Student']) {
    await test(`2_${role}. PATCH denies ${role} (403) on both enrolments and cohorts`, async () => {
      const db = makeDb();
      const sess = async () => ({ user: { id: 'u1' }, role, tenantId: 'tA' });
      const enr = loadRoute('app/api/enrolments/[id]/route.ts', sess, async () => makeMockSupabase(db));
      const coh = loadRoute('app/api/admissions/cohorts/[id]/route.ts', sess, async () => makeMockSupabase(db));
      assert.strictEqual((await enr.PATCH(req({ status: 'COMPLETED' }), { params: Promise.resolve({ id: 'enr_1' }) })).status, 403);
      assert.strictEqual((await coh.PATCH(req({ name: 'Nope' }), { params: Promise.resolve({ id: 'coh_1' }) })).status, 403);
    });
  }

  // 3. Disallowed / immutable / financial fields rejected (400)
  await test('3. PATCH /api/enrolments/[id] rejects agreed_tuition_fee, id, tenant_id, student_id (400)', async () => {
    const db = makeDb();
    const sess = async () => ({ user: { id: 'sa' }, role: 'Super Admin', tenantId: 'tA' });
    const enr = loadRoute('app/api/enrolments/[id]/route.ts', sess, async () => makeMockSupabase(db));
    for (const bad of [{ agreed_tuition_fee: 1 }, { id: 'x' }, { tenant_id: 'tB' }, { student_id: 's2' }]) {
      const r = await enr.PATCH(req(bad), { params: Promise.resolve({ id: 'enr_1' }) });
      assert.strictEqual(r.status, 400);
    }
  });

  await test('4. PATCH /api/admissions/cohorts/[id] rejects immutable cohort_code, id, tenant_id, metadata (400)', async () => {
    const db = makeDb();
    const sess = async () => ({ user: { id: 'sa' }, role: 'Super Admin', tenantId: 'tA' });
    const coh = loadRoute('app/api/admissions/cohorts/[id]/route.ts', sess, async () => makeMockSupabase(db));
    for (const bad of [{ cohort_code: 'NEW' }, { id: 'x' }, { tenant_id: 'tB' }, { metadata: {} }]) {
      const r = await coh.PATCH(req(bad), { params: Promise.resolve({ id: 'coh_1' }) });
      assert.strictEqual(r.status, 400);
    }
  });

  // 5. Cross-tenant denial (404)
  await test('5. Cross-tenant PATCH denied on both routes (404, target unchanged)', async () => {
    const db = makeDb();
    const sess = async () => ({ user: { id: 'sa' }, role: 'Super Admin', tenantId: 'tA' });
    const enr = loadRoute('app/api/enrolments/[id]/route.ts', sess, async () => makeMockSupabase(db));
    const coh = loadRoute('app/api/admissions/cohorts/[id]/route.ts', sess, async () => makeMockSupabase(db));
    assert.strictEqual((await enr.PATCH(req({ status: 'CANCELLED' }), { params: Promise.resolve({ id: 'enr_2' }) })).status, 404);
    assert.strictEqual((await coh.PATCH(req({ name: 'Hijack' }), { params: Promise.resolve({ id: 'coh_B' }) })).status, 404);
    assert.strictEqual(db.enrolments[1].status, 'ACTIVE');
    assert.strictEqual(db.cohorts[3].name, 'Other Tenant');
  });

  // 6. Valid Super Admin edit persists ONLY target row & allowlisted fields
  await test('6. Valid Super Admin enrolment edit persists target row only', async () => {
    const db = makeDb();
    const sess = async () => ({ user: { id: 'sa' }, role: 'Super Admin', tenantId: 'tA' });
    const enr = loadRoute('app/api/enrolments/[id]/route.ts', sess, async () => makeMockSupabase(db));
    const r = await enr.PATCH(req({ status: 'COMPLETED' }), { params: Promise.resolve({ id: 'enr_1' }) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(db.enrolments[0].status, 'COMPLETED');
    assert.strictEqual(db.enrolments[1].status, 'ACTIVE');
    assert.strictEqual(db.enrolments[0].agreed_tuition_fee, 100000);
  });

  // 7. Cohort validation: end_date < start_date & capacity < 1 rejected (400)
  await test('7. Cohort PATCH rejects invalid dates and non-positive capacity (400)', async () => {
    const db = makeDb();
    const sess = async () => ({ user: { id: 'sa' }, role: 'Super Admin', tenantId: 'tA' });
    const coh = loadRoute('app/api/admissions/cohorts/[id]/route.ts', sess, async () => makeMockSupabase(db));
    assert.strictEqual((await coh.PATCH(req({ end_date: '2026-01-01' }), { params: Promise.resolve({ id: 'coh_1' }) })).status, 400);
    assert.strictEqual((await coh.PATCH(req({ capacity: 0 }), { params: Promise.resolve({ id: 'coh_1' }) })).status, 400);
    assert.strictEqual((await coh.PATCH(req({ capacity: 2.5 }), { params: Promise.resolve({ id: 'coh_1' }) })).status, 400);
  });

  // 8. Cohort GET facilitator distinction
  await test('8. Cohort GET distinguishes assigned, Unassigned, and broken lookup', async () => {
    const db = makeDb();
    const sess = async () => ({ user: { id: 'sa' }, role: 'Super Admin', tenantId: 'tA' });
    const coh = loadRoute('app/api/admissions/cohorts/[id]/route.ts', sess, async () => makeMockSupabase(db));
    const r1 = await coh.GET({}, { params: Promise.resolve({ id: 'coh_1' }) });
    const r2 = await coh.GET({}, { params: Promise.resolve({ id: 'coh_unassigned' }) });
    const r3 = await coh.GET({}, { params: Promise.resolve({ id: 'coh_broken_fac' }) });
    assert.strictEqual(r1.body.cohort.facilitator_display, 'Jane Doe');
    assert.strictEqual(r2.body.cohort.facilitator_display, 'Unassigned');
    assert.strictEqual(r3.body.cohort.facilitator_display, 'Facilitator lookup unavailable');
  });

  console.log(`\nPROD_OPS_03R_HANDLER_SUMMARY|PASSED=${passed}|FAILED=0|TOTAL=${passed}`);
})().catch((e) => {
  console.error('TEST_FAIL:', e.message);
  process.exit(1);
});
