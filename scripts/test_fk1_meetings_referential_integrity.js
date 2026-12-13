/**
 * scripts/test_fk1_meetings_referential_integrity.js
 *
 * Wave 2B-3D.3H.11C.FK-1 — Focused Route-Handler Regression Suite
 * Execution Mode: MOCKED_ROUTE_HANDLER_TEST (actual route.ts compiled via TypeScript;
 * Supabase client and auth session injected in-memory; NOT live HTTP/PostgREST certification).
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');

let totalPassed = 0;
let totalFailed = 0;
const queue = [];

function test(name, fn) {
  queue.push({ name, fn });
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

function loadTsRoute(relPath, moduleMocks) {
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
  const localRequire = (spec) => {
    if (Object.prototype.hasOwnProperty.call(moduleMocks, spec)) {
      return moduleMocks[spec];
    }
    return require(spec);
  };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', transpiled);
  fn(localRequire, mod, mod.exports, fullPath, path.dirname(fullPath));
  return mod.exports;
}

function makePostRequest(body) {
  return {
    async json() {
      return body;
    },
    nextUrl: new URL('http://localhost/api/admissions/cohorts/bulk'),
  };
}

function makeDeletePersonnelRequest(id) {
  const urlStr = `http://localhost/api/admin/personnel?id=${encodeURIComponent(id)}`;
  return {
    url: urlStr,
    nextUrl: new URL(urlStr),
  };
}

function createCohortSupabaseMock(config) {
  const calls = [];
  return {
    calls,
    from(table) {
      const ctx = { table, op: null, filters: {}, inFilter: null, selectOpts: null, deleteOpts: null };
      const chain = {
        select(_cols, opts) {
          ctx.op = 'select';
          ctx.selectOpts = opts || null;
          return chain;
        },
        delete(opts) {
          ctx.op = 'delete';
          ctx.deleteOpts = opts || null;
          return chain;
        },
        update(_payload) {
          ctx.op = 'update';
          return chain;
        },
        eq(col, val) {
          ctx.filters[col] = val;
          return chain;
        },
        in(col, vals) {
          ctx.inFilter = { col, vals };
          return chain;
        },
        then(resolve, reject) {
          calls.push({ ...ctx, filters: { ...ctx.filters } });
          Promise.resolve(config.handle(ctx)).then(resolve, reject);
        },
      };
      return chain;
    },
  };
}

function createPersonnelSupabaseMock(config) {
  const calls = [];
  return {
    calls,
    from(table) {
      const ctx = { table, op: null, filters: {} };
      const chain = {
        select(_cols, opts) {
          ctx.op = 'select';
          ctx.selectOpts = opts || null;
          return chain;
        },
        delete(opts) {
          ctx.op = 'delete';
          ctx.deleteOpts = opts || null;
          return chain;
        },
        eq(col, val) {
          ctx.filters[col] = val;
          return chain;
        },
        single() {
          ctx.maybeSingle = true;
          calls.push({ ...ctx, filters: { ...ctx.filters } });
          return Promise.resolve(config.handle(ctx));
        },
        maybeSingle() {
          ctx.maybeSingle = true;
          calls.push({ ...ctx, filters: { ...ctx.filters } });
          return Promise.resolve(config.handle(ctx));
        },
        then(resolve, reject) {
          calls.push({ ...ctx, filters: { ...ctx.filters } });
          Promise.resolve(config.handle(ctx)).then(resolve, reject);
        },
      };
      return chain;
    },
  };
}

const TENANT_A = 'aaaaaaaa-0001-4000-8000-000000000001';
const TENANT_B = 'aaaaaaaa-0002-4000-8000-000000000002';

function loadCohortRoute(sessionObj, supabaseMock) {
  return loadTsRoute('app/api/admissions/cohorts/bulk/route.ts', {
    'next/server': makeNextServerMock(),
    '@/lib/auth/server': { getAuthoritativeSession: async () => sessionObj },
    '@/lib/supabase/server': { createServerClient: async () => supabaseMock },
  });
}

function loadPersonnelRoute(authResult, supabaseMock) {
  return loadTsRoute('app/api/admin/personnel/route.ts', {
    'next/server': makeNextServerMock(),
    '@/lib/auth/server': { requireAuth: async () => authResult },
    '@/lib/supabase/server': { createServerClient: async () => supabaseMock },
    '@/lib/admin/personnel-queries': {
      getAdminPersonnelList: async () => [],
      createPersonnelRecord: async () => ({}),
      updatePersonnelRecord: async () => ({}),
    },
    '@/lib/finance/queries': { recordFinanceAuditLog: async () => ({}) },
  });
}

// ── COHORT BULK ROUTE TESTS ──────────────────────────────────────────────────

test('01. Cohort with no meeting or enrolment dependencies deletes cleanly (HTTP 200, deletedCount=1)', async () => {
  const sb = createCohortSupabaseMock({
    handle(ctx) {
      if (ctx.op === 'select' && (ctx.table === 'enrolments' || ctx.table === 'meetings')) {
        assert.strictEqual(ctx.filters.tenant_id, TENANT_A);
        return { count: 0, error: null };
      }
      if (ctx.op === 'delete' && ctx.table === 'cohorts') {
        assert.strictEqual(ctx.filters.tenant_id, TENANT_A);
        return { error: null, count: 1 };
      }
      throw new Error(`Unexpected call: ${ctx.table} ${ctx.op}`);
    },
  });
  const route = loadCohortRoute({ user: { id: 'u1' }, role: 'Super Admin', tenantId: TENANT_A }, sb);
  const res = await route.POST(makePostRequest({ action: 'DELETE', cohortIds: ['coh_clean'] }));
  const body = await res.json();
  assert.strictEqual(res.status, 200);
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.deletedCount, 1);
  assert.strictEqual(body.partial, false);
});

test('02. Cohort CHECK_DEPENDENCIES reports Meetings alongside Enrolled Students', async () => {
  const sb = createCohortSupabaseMock({
    handle(ctx) {
      if (ctx.table === 'cohorts' && ctx.op === 'select') {
        return { data: [{ id: 'coh_m', cohort_code: 'C-01', name: 'Cohort M' }], error: null };
      }
      if (ctx.table === 'enrolments') return { count: 0, error: null };
      if (ctx.table === 'meetings') return { count: 2, error: null };
      return { data: [], error: null };
    },
  });
  const route = loadCohortRoute({ user: { id: 'u1' }, role: 'Super Admin', tenantId: TENANT_A }, sb);
  const res = await route.POST(makePostRequest({ action: 'CHECK_DEPENDENCIES', cohortIds: ['coh_m'] }));
  const body = await res.json();
  assert.strictEqual(res.status, 200);
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.reports[0].canDelete, false);
  assert.match(body.reports[0].blockedReason, /2 meeting\(s\)/);
  assert.deepStrictEqual(body.reports[0].dependencies, [
    { label: 'Enrolled Students', count: 0 },
    { label: 'Meetings', count: 2 },
  ]);
});

test('03. Cohort DELETE blocked with HTTP 409 Conflict when meeting dependencies exist', async () => {
  let deleteCalled = false;
  const sb = createCohortSupabaseMock({
    handle(ctx) {
      if (ctx.table === 'enrolments') return { count: 0, error: null };
      if (ctx.table === 'meetings') return { count: 1, error: null };
      if (ctx.op === 'delete') {
        deleteCalled = true;
        return { error: null, count: 1 };
      }
      return { count: 0, error: null };
    },
  });
  const route = loadCohortRoute({ user: { id: 'u1' }, role: 'Super Admin', tenantId: TENANT_A }, sb);
  const res = await route.POST(makePostRequest({ action: 'DELETE', cohortIds: ['coh_mtg'] }));
  const body = await res.json();
  assert.strictEqual(res.status, 409);
  assert.strictEqual(body.code, 'DEPENDENCIES_EXIST');
  assert.strictEqual(deleteCalled, false);
});

test('04. Cohort DELETE blocked with HTTP 409 Conflict when enrolment dependencies exist', async () => {
  const sb = createCohortSupabaseMock({
    handle(ctx) {
      if (ctx.table === 'enrolments') return { count: 3, error: null };
      if (ctx.table === 'meetings') return { count: 0, error: null };
      return { count: 0, error: null };
    },
  });
  const route = loadCohortRoute({ user: { id: 'u1' }, role: 'Finance Manager', tenantId: TENANT_A }, sb);
  const res = await route.POST(makePostRequest({ action: 'DELETE', cohortIds: ['coh_enr'] }));
  const body = await res.json();
  assert.strictEqual(res.status, 409);
  assert.strictEqual(body.code, 'DEPENDENCIES_EXIST');
  assert.match(body.error, /3 student enrolment\(s\)/);
});

test('05. Dependency-query error fails closed with HTTP 503 (never coerces error to 0)', async () => {
  let deleteCalled = false;
  const sb = createCohortSupabaseMock({
    handle(ctx) {
      if (ctx.table === 'enrolments') return { count: 0, error: null };
      if (ctx.table === 'meetings') return { count: null, error: { message: 'timeout' } };
      if (ctx.op === 'delete') deleteCalled = true;
      return { error: null, count: 0 };
    },
  });
  const route = loadCohortRoute({ user: { id: 'u1' }, role: 'Super Admin', tenantId: TENANT_A }, sb);
  const res = await route.POST(makePostRequest({ action: 'DELETE', cohortIds: ['coh_err'] }));
  const body = await res.json();
  assert.strictEqual(res.status, 503);
  assert.strictEqual(body.dependencyCheckUnavailable, true);
  assert.strictEqual(deleteCalled, false);
});

test('06. Unauthorized role denied with HTTP 403 Forbidden', async () => {
  const sb = createCohortSupabaseMock({ handle: () => ({ count: 0, error: null }) });
  for (const role of ['Staff', 'Finance Staff', 'Facilitator', 'Student']) {
    const route = loadCohortRoute({ user: { id: 'u2' }, role, tenantId: TENANT_A }, sb);
    const res = await route.POST(makePostRequest({ action: 'DELETE', cohortIds: ['coh_1'] }));
    assert.strictEqual(res.status, 403, `Expected 403 for ${role}`);
  }
  assert.strictEqual(sb.calls.length, 0);
});

test('07. Missing session or tenantId denied with HTTP 401 Unauthorized', async () => {
  const sb = createCohortSupabaseMock({ handle: () => ({ count: 0, error: null }) });
  const r1 = loadCohortRoute(null, sb);
  assert.strictEqual((await r1.POST(makePostRequest({ action: 'DELETE', cohortIds: ['c1'] }))).status, 401);
  const r2 = loadCohortRoute({ user: { id: 'u1' }, role: 'Super Admin', tenantId: '' }, sb);
  assert.strictEqual((await r2.POST(makePostRequest({ action: 'DELETE', cohortIds: ['c1'] }))).status, 401);
});

test('08. Database SQLSTATE 23503 conflict (e.g. concurrent insert) mapped to HTTP 409 Conflict', async () => {
  const sb = createCohortSupabaseMock({
    handle(ctx) {
      if (ctx.op === 'select') return { count: 0, error: null };
      if (ctx.op === 'delete') return { error: { code: '23503', message: 'violates fk_meetings_tenant_cohort' }, count: null };
      return { error: null };
    },
  });
  const route = loadCohortRoute({ user: { id: 'u1' }, role: 'Super Admin', tenantId: TENANT_A }, sb);
  const res = await route.POST(makePostRequest({ action: 'DELETE', cohortIds: ['coh_race'] }));
  const body = await res.json();
  assert.strictEqual(res.status, 409);
  assert.strictEqual(body.code, 'DEPENDENCIES_EXIST');
});

test('09. Unexpected non-23503 database error returns HTTP 500 (not 409)', async () => {
  const sb = createCohortSupabaseMock({
    handle(ctx) {
      if (ctx.op === 'select') return { count: 0, error: null };
      if (ctx.op === 'delete') return { error: { code: '08006', message: 'connection failure' }, count: null };
      return { error: null };
    },
  });
  const route = loadCohortRoute({ user: { id: 'u1' }, role: 'Super Admin', tenantId: TENANT_A }, sb);
  const res = await route.POST(makePostRequest({ action: 'DELETE', cohortIds: ['coh_500'] }));
  assert.strictEqual(res.status, 500);
});

test('10. Zero-row deletion (e.g. cross-tenant ID) returns HTTP 404 (never silent 200)', async () => {
  const sb = createCohortSupabaseMock({
    handle(ctx) {
      if (ctx.op === 'select') {
        assert.strictEqual(ctx.filters.tenant_id, TENANT_A);
        return { count: 0, error: null };
      }
      if (ctx.op === 'delete') {
        assert.strictEqual(ctx.filters.tenant_id, TENANT_A);
        return { error: null, count: 0 };
      }
      return { error: null };
    },
  });
  const route = loadCohortRoute({ user: { id: 'u1' }, role: 'Super Admin', tenantId: TENANT_A }, sb);
  const res = await route.POST(makePostRequest({ action: 'DELETE', cohortIds: ['coh_in_tenant_b'] }));
  const body = await res.json();
  assert.strictEqual(res.status, 404);
  assert.strictEqual(body.code, 'NOT_FOUND_OR_UNAUTHORIZED');
});

test('11. Bulk partial deletion explicitly reports requestedCount, deletedCount, and partial=true', async () => {
  const sb = createCohortSupabaseMock({
    handle(ctx) {
      if (ctx.op === 'select') return { count: 0, error: null };
      if (ctx.op === 'delete') return { error: null, count: 1 };
      return { error: null };
    },
  });
  const route = loadCohortRoute({ user: { id: 'u1' }, role: 'Super Admin', tenantId: TENANT_A }, sb);
  const res = await route.POST(makePostRequest({ action: 'DELETE', cohortIds: ['coh_1', 'coh_missing'] }));
  const body = await res.json();
  assert.strictEqual(res.status, 200);
  assert.strictEqual(body.requestedCount, 2);
  assert.strictEqual(body.deletedCount, 1);
  assert.strictEqual(body.partial, true);
});

// ── PERSONNEL ROUTE CONFLICT & ROLE VERIFICATION ─────────────────────────────

test('12. Personnel DELETE blocks meeting-referenced personnel (HTTP 409) & maps DB 23503 to HTTP 409', async () => {
  // Case A: precheck catches meeting assignment
  const sbPre = createPersonnelSupabaseMock({
    handle(ctx) {
      if (ctx.table === 'personnel' && ctx.maybeSingle) {
        return { data: { id: 'p1', user_id: null, employee_id: 'E-1', full_name: 'Fac One', tenant_id: TENANT_A }, error: null };
      }
      if (ctx.table === 'meetings') return { count: 1, error: null };
      return { count: 0, error: null };
    },
  });
  const pRoute1 = loadPersonnelRoute({ session: { user: { id: 'sa1' }, role: 'Super Admin', tenantId: TENANT_A }, errorResponse: null }, sbPre);
  const res1 = await pRoute1.DELETE(makeDeletePersonnelRequest('p1'));
  const b1 = await res1.json();
  assert.strictEqual(res1.status, 409);
  assert.strictEqual(b1.code, 'DEPENDENCIES_OR_ATTRIBUTION_EXIST');

  // Case B: concurrent DB 23503 mapped to HTTP 409
  const sb23503 = createPersonnelSupabaseMock({
    handle(ctx) {
      if (ctx.table === 'personnel' && ctx.maybeSingle) {
        return { data: { id: 'p2', user_id: null, employee_id: 'E-2', full_name: 'Fac Two', tenant_id: TENANT_A }, error: null };
      }
      if (ctx.table === 'personnel' && ctx.op === 'delete') {
        return { error: { code: '23503', message: 'violates fk_meetings_tenant_facilitator' }, count: null };
      }
      return { count: 0, error: null };
    },
  });
  const pRoute2 = loadPersonnelRoute({ session: { user: { id: 'sa1' }, role: 'Super Admin', tenantId: TENANT_A }, errorResponse: null }, sb23503);
  const res2 = await pRoute2.DELETE(makeDeletePersonnelRequest('p2'));
  const b2 = await res2.json();
  assert.strictEqual(res2.status, 409);
  assert.strictEqual(b2.code, 'DEPENDENCIES_OR_ATTRIBUTION_EXIST');
});

test('13. Personnel DELETE blocks cohort lead facilitator (DEC-42-01, HTTP 409) & preserves Super Admin restriction', async () => {
  const sbCohLead = createPersonnelSupabaseMock({
    handle(ctx) {
      if (ctx.table === 'personnel' && ctx.maybeSingle) {
        return { data: { id: 'p3', user_id: null, employee_id: 'E-3', full_name: 'Lead Fac', tenant_id: TENANT_A }, error: null };
      }
      if (ctx.table === 'cohorts') return { count: 1, error: null };
      return { count: 0, error: null };
    },
  });
  const pRoute = loadPersonnelRoute({ session: { user: { id: 'sa1' }, role: 'Super Admin', tenantId: TENANT_A }, errorResponse: null }, sbCohLead);
  const res = await pRoute.DELETE(makeDeletePersonnelRequest('p3'));
  const body = await res.json();
  assert.strictEqual(res.status, 409);
  assert.match(body.error, /cohort leadership/i);

  // Verify unauthorized Finance Manager rejected via requireAuth errorResponse
  const NextResp = makeNextServerMock().NextResponse;
  const deniedRoute = loadPersonnelRoute({ session: null, errorResponse: NextResp.json({ error: 'Forbidden' }, { status: 403 }) }, sbCohLead);
  const deniedRes = await deniedRoute.DELETE(makeDeletePersonnelRequest('p3'));
  assert.strictEqual(deniedRes.status, 403);
});

(async () => {
  console.log('=== FK-1 Focused Route-Handler Regression Suite (MOCKED_ROUTE_HANDLER_TEST) ===');
  for (const item of queue) {
    try {
      await item.fn();
      console.log(`  PASS: ${item.name}`);
      totalPassed++;
    } catch (err) {
      console.error(`  FAIL: ${item.name}`);
      console.error(`        ${err.message}`);
      totalFailed++;
    }
  }
  console.log(`FK1_APP_TEST_SUMMARY|MODE=MOCKED_ROUTE_HANDLER_TEST|PASS=${totalPassed}|FAIL=${totalFailed}|TOTAL=${totalPassed + totalFailed}`);
  if (totalFailed > 0) process.exit(1);
})();
