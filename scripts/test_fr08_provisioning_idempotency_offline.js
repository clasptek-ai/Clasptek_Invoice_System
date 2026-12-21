'use strict';

/**
 * FR-08 Section 10 — Mandatory Provisioning Idempotency & Activation Integrity Suite
 * Covers all 17 required provisioning scenarios against api/admin.js & lib/admin/personnel-queries.ts:
 *  1. Missing key (400 IDEMPOTENCY_KEY_REQUIRED)
 *  2. Invalid key (400 INVALID_IDEMPOTENCY_KEY)
 *  3. Successful operation (201, COMPLETED marker written, invited -> atomic RPC active)
 *  4. Identical replay (200 idempotentReplay: true, zero extra GoTrue calls)
 *  5. Conflicting request reuse (409 IDEMPOTENCY_KEY_CONFLICT)
 *  6. Cross-actor reuse in same tenant (409 IDEMPOTENCY_KEY_CONFLICT)
 *  7. Cross-tenant reuse of same raw key (isolated namespace, succeeds independently)
 *  8. Concurrent duplicate requests (1 created, 1 blocked 409/replayed, 1 GoTrue POST total)
 *  9. External Auth timeout (504 AUTH_PROVISION_UNCERTAIN, reservation retained as UNCERTAIN)
 * 10. Process interruption after durable RESERVED (retry -> 409 PROVISION_IN_PROGRESS_OR_UNCERTAIN, 0 GoTrue)
 * 11. Process interruption / failure after Auth creation (personnel insert fail -> clean rollback)
 * 12. Failure before activation (membership insert fail -> clean rollback, hasActiveAccess=false)
 * 13. Mandatory audit failure (500 AUDIT_LOG_FAILED_AFTER_PROVISION, hasActiveAccess=false)
 * 14. Combined compensation failures (auth_delete fail -> quarantined suspended, hasActiveAccess=false)
 * 15. Safe retry after uncertain provider outcome (409 blocks duplicate GoTrue creation)
 * 16. No active access before audited activation (reactivateUserAccess requires status='suspended')
 * 17. Preservation of pre-existing resources (profile exists -> 409 USER_EXISTS, 0 DELETEs)
 * + Legacy HTML callers parity & X-Idempotency-Key presence check
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const adminHandler = require(path.join(ROOT, 'api/admin.js'));

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const ADMIN_2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const FAKE_JWT_1 = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhMSJ9.sig';
const FAKE_JWT_2 = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhMiJ9.sig';

process.env.SUPABASE_URL = 'https://dwhjoiebzwnjdpcvcwvs.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://dwhjoiebzwnjdpcvcwvs.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';

let passed = 0;
let failed = 0;
async function test(id, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${id}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${id}: ${err.message}`);
  }
}

function makeReqRes({ headers = {}, body = {} }) {
  const res = {
    statusCode: 200,
    headers: {},
    raw: '',
    setHeader(k, v) { this.headers[k] = v; },
    end(d) { this.raw = d || ''; },
    getJson() { return JSON.parse(this.raw || '{}'); },
  };
  const req = {
    method: 'POST',
    url: '/api/admin/provision-user',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  };
  return { req, res };
}

function createStore() {
  const idemp = new Map();
  const memberships = new Map([
    [`${TENANT_A}:${ADMIN_1}`, { tenant_id: TENANT_A, user_id: ADMIN_1, role: 'SUPER_ADMIN', status: 'active' }],
    [`${TENANT_A}:${ADMIN_2}`, { tenant_id: TENANT_A, user_id: ADMIN_2, role: 'SUPER_ADMIN', status: 'active' }],
    [`${TENANT_B}:${ADMIN_1}`, { tenant_id: TENANT_B, user_id: ADMIN_1, role: 'SUPER_ADMIN', status: 'active' }],
  ]);
  const profiles = new Map();
  const authUsers = new Map();
  const personnel = new Map();
  let authPostCalls = 0;
  let authDeleteCalls = 0;
  let hooks = {};

  const attach = () => {
    adminHandler.setTestHttpsInterceptor(async (url, opts, payload) => {
      if (url.includes('/auth/v1/user')) {
        const uid = opts.headers.Authorization === `Bearer ${FAKE_JWT_2}` ? ADMIN_2 : ADMIN_1;
        return { status: 200, body: { id: uid } };
      }
      if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'GET') {
        const uid = opts.headers.Authorization === `Bearer ${FAKE_JWT_2}` ? ADMIN_2 : ADMIN_1;
        const rows = [...memberships.values()].filter((m) => m.user_id === uid);
        return { status: 200, body: rows };
      }
      if (url.includes('/rest/v1/profiles') && opts.method === 'GET') {
        const m = url.match(/email=eq\.([^&]+)/);
        const em = m ? decodeURIComponent(m[1]) : '';
        const found = [...profiles.values()].filter((p) => p.email === em);
        return { status: 200, body: found };
      }
      if (url.includes('/rest/v1/idempotency_keys')) {
        if (opts.method === 'GET') {
          const idM = url.match(/[?&]id=eq\.([^&]+)/);
          const tidM = url.match(/[?&]tenant_id=eq\.([^&]+)/);
          if (!idM) return { status: 200, body: [] };
          const key = decodeURIComponent(idM[1]);
          const row = idemp.get(key);
          if (row && (!tidM || row.tenant_id === tidM[1])) return { status: 200, body: [row] };
          return { status: 200, body: [] };
        }
        if (opts.method === 'POST') {
          if (payload.resource_type === 'provision_reconciliation_required') {
            idemp.set(payload.id, { ...payload });
            return { status: 201, body: [payload] };
          }
          if (idemp.has(payload.id)) return { status: 409, body: { code: '23505', message: 'duplicate key' } };
          idemp.set(payload.id, { ...payload });
          return { status: 201, body: [payload] };
        }
        if (opts.method === 'PATCH') {
          const idM = url.match(/[?&]id=eq\.([^&]+)/);
          const key = idM ? decodeURIComponent(idM[1]) : '';
          const row = idemp.get(key);
          if (row) idemp.set(key, { ...row, ...payload });
          return { status: 204, body: '' };
        }
        if (opts.method === 'DELETE') {
          const idM = url.match(/[?&]id=eq\.([^&]+)/);
          const key = idM ? decodeURIComponent(idM[1]) : '';
          idemp.delete(key);
          return { status: 204, body: '' };
        }
      }
      if (url.includes('/auth/v1/admin/users') && opts.method === 'POST') {
        authPostCalls++;
        if (hooks.authPost) return hooks.authPost(payload);
        const uid = crypto.randomUUID();
        authUsers.set(uid, { id: uid, email: payload.email });
        return { status: 200, body: { id: uid, email: payload.email } };
      }
      if (url.includes('/auth/v1/admin/users/') && opts.method === 'DELETE') {
        authDeleteCalls++;
        if (hooks.authDelete) return hooks.authDelete(url);
        const uid = url.split('/').pop();
        authUsers.delete(uid);
        return { status: 204, body: '' };
      }
      if (url.includes('/rest/v1/profiles') && opts.method === 'POST') {
        profiles.set(payload.id, { ...payload });
        return { status: 201, body: '' };
      }
      if (url.includes('/rest/v1/profiles') && opts.method === 'DELETE') {
        const m = url.match(/id=eq\.([^&]+)/);
        if (m) profiles.delete(decodeURIComponent(m[1]));
        return { status: 204, body: '' };
      }
      if (url.includes('/rest/v1/personnel') && opts.method === 'GET') return { status: 200, body: [] };
      if (url.includes('/rest/v1/personnel') && opts.method === 'POST') {
        if (hooks.personnelPost) return hooks.personnelPost(payload);
        personnel.set(payload.id, { ...payload });
        return { status: 201, body: [payload] };
      }
      if (url.includes('/rest/v1/personnel') && opts.method === 'DELETE') {
        const m = url.match(/id=eq\.([^&]+)/);
        if (m) personnel.delete(decodeURIComponent(m[1]));
        return { status: 204, body: '' };
      }
      if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'POST') {
        if (hooks.membershipPost) return hooks.membershipPost(payload);
        memberships.set(`${payload.tenant_id}:${payload.user_id}`, { ...payload });
        return { status: 201, body: '' };
      }
      if (url.includes('/rest/v1/tenant_memberships') && opts.method === 'PATCH') {
        const uM = url.match(/user_id=eq\.([^&]+)/);
        const tM = url.match(/tenant_id=eq\.([^&]+)/);
        if (uM && tM) {
          const k = `${tM[1]}:${decodeURIComponent(uM[1])}`;
          const row = memberships.get(k);
          if (row) memberships.set(k, { ...row, ...payload });
        }
        return { status: 204, body: '' };
      }
      if (url.includes('/rest/v1/rpc/activate_provisioned_user_with_audit') && opts.method === 'POST') {
        if (hooks.activateRpc) return hooks.activateRpc(payload);
        const k = `${payload.p_tenant_id}:${payload.p_target_user_id}`;
        const row = memberships.get(k);
        if (!row || row.status !== 'invited') return { status: 400, body: { code: 'P0009', message: 'not invited' } };
        memberships.set(k, { ...row, status: 'active' });
        return { status: 200, body: { ok: true, status: 'active' } };
      }
      return { status: 200, body: [] };
    });
  };

  return {
    idemp, memberships, profiles, authUsers, personnel,
    get authPostCalls() { return authPostCalls; },
    get authDeleteCalls() { return authDeleteCalls; },
    setHooks(h) { hooks = h || {}; },
    attach,
  };
}

function baseBody(overrides = {}) {
  return {
    email: 'new.user@clasptek.test',
    password: 'StrongPassword123!',
    fullName: 'Ada Lovelace',
    role: 'STAFF',
    employeeType: 'staff',
    ...overrides,
  };
}

function loadPersonnelQueriesMocked(updateFilterLog) {
  const filePath = path.join(ROOT, 'lib/admin/personnel-queries.ts');
  const code = fs.readFileSync(filePath, 'utf8');
  const out = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const mod = { exports: {} };
  const fakeReq = (id) => {
    if (id === '@/types/auth') return require(path.join(ROOT, 'types/auth.ts'));
    if (id === '@/lib/supabase/server') return { createServerClient: async () => ({}), createSupabaseServiceClient: () => ({}) };
    if (id === '@/lib/finance/queries') return { recordFinanceAuditLog: async () => {} };
    if (id === '@/lib/auth/redirects') return { resolveValidatedInvitationRedirectUrl: () => ({ ok: true, redirectUrl: 'http://localhost:3000/reset-password' }) };
    if (id.startsWith('./') || id.startsWith('../')) return {};
    return require(id);
  };
  new Function('require', 'module', 'exports', out)(fakeReq, mod, mod.exports);
  mod.exports.setPersonnelQueriesDepsForTests({
    createServerClient: async () => ({
      from: () => ({
        update: () => {
          const filters = [];
          const chain = {
            eq(k, v) { filters.push([k, v]); return chain; },
            select() { return chain; },
            async maybeSingle() {
              updateFilterLog.push(filters);
              const hasSuspended = filters.some(([k, v]) => k === 'status' && v === 'suspended');
              return hasSuspended ? { data: null, error: null } : { data: { user_id: 'u-inv', status: 'active' }, error: null };
            },
          };
          return chain;
        },
      }),
    }),
  });
  return mod.exports;
}

(async () => {
  console.log('\n=== FR-08 Mandatory Provisioning Idempotency & Activation Integrity ===');

  await test('01_MissingIdempotencyKeyRejected400BeforeAuth', async () => {
    const s = createStore(); s.attach();
    const { req, res } = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A }, body: baseBody() });
    await adminHandler(req, res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.getJson().code, 'IDEMPOTENCY_KEY_REQUIRED');
    assert.strictEqual(s.authPostCalls, 0);
  });

  await test('02_InvalidIdempotencyKeyRejected400BeforeAuth', async () => {
    const s = createStore(); s.attach();
    for (const bad of ['short', 'has space here', 'evil<script>alert(1)</script>']) {
      const { req, res } = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': bad }, body: baseBody() });
      await adminHandler(req, res);
      assert.strictEqual(res.statusCode, 400, `Expected 400 for ${bad}`);
      assert.strictEqual(res.getJson().code, 'INVALID_IDEMPOTENCY_KEY');
    }
    assert.strictEqual(s.authPostCalls, 0);
  });

  await test('03_04_05_06_07_Success_Replay_Conflict_CrossActor_CrossTenant', async () => {
    const s = createStore(); s.attach();
    const key = 'fr08-op-key-0001';
    const r1 = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': key }, body: baseBody() });
    await adminHandler(r1.req, r1.res);
    assert.strictEqual(r1.res.statusCode, 201);
    const out1 = r1.res.getJson();
    assert.strictEqual(s.authPostCalls, 1);

    // 04: Identical replay -> 200 idempotentReplay: true, ZERO extra GoTrue calls
    const rRep = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': key }, body: baseBody() });
    await adminHandler(rRep.req, rRep.res);
    assert.strictEqual(rRep.res.statusCode, 200);
    assert.strictEqual(rRep.res.getJson().idempotentReplay, true);
    assert.strictEqual(rRep.res.getJson().user.id, out1.user.id);
    assert.strictEqual(s.authPostCalls, 1);

    // 05: Conflicting request reuse -> 409 IDEMPOTENCY_KEY_CONFLICT
    const rConf = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': key }, body: baseBody({ email: 'other@clasptek.test' }) });
    await adminHandler(rConf.req, rConf.res);
    assert.strictEqual(rConf.res.statusCode, 409);
    assert.strictEqual(rConf.res.getJson().code, 'IDEMPOTENCY_KEY_CONFLICT');

    // 06: Cross-actor reuse in same tenant -> 409 IDEMPOTENCY_KEY_CONFLICT
    const rCrossAct = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_2}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': key }, body: baseBody() });
    await adminHandler(rCrossAct.req, rCrossAct.res);
    assert.strictEqual(rCrossAct.res.statusCode, 409);
    assert.strictEqual(rCrossAct.res.getJson().code, 'IDEMPOTENCY_KEY_CONFLICT');

    // 07: Cross-tenant reuse of same raw key -> isolated namespace, succeeds independently
    const rCrossTen = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_B, 'x-idempotency-key': key }, body: baseBody({ email: 'tenantb@clasptek.test' }) });
    await adminHandler(rCrossTen.req, rCrossTen.res);
    assert.strictEqual(rCrossTen.res.statusCode, 201);
    assert.strictEqual(s.authPostCalls, 2);
  });

  await test('08_ConcurrentDuplicateRequestsCreateExactlyOneAuthUser', async () => {
    const s = createStore(); s.attach();
    s.setHooks({
      authPost: async (p) => {
        await new Promise((r) => setTimeout(r, 20));
        const uid = crypto.randomUUID();
        s.authUsers.set(uid, { id: uid, email: p.email });
        return { status: 200, body: { id: uid, email: p.email } };
      },
    });
    const key = 'fr08-concurrent-key-9';
    const reqs = Array.from({ length: 4 }, () => makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': key }, body: baseBody({ email: 'race@clasptek.test' }) }));
    await Promise.all(reqs.map(({ req, res }) => adminHandler(req, res)));
    const statuses = reqs.map(({ res }) => res.statusCode);
    assert.strictEqual(statuses.filter((st) => st === 201).length, 1);
    assert.strictEqual(statuses.filter((st) => st === 409 || st === 200).length, 3);
    assert.strictEqual(s.authPostCalls, 1);
  });

  await test('09_15_AuthTimeoutRetainsUncertainReservationAndBlocksDuplicateRetry', async () => {
    const s = createStore(); s.attach();
    s.setHooks({ authPost: async () => { throw new Error('ETIMEDOUT'); } });
    const key = 'fr08-timeout-key-01';
    const r1 = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': key }, body: baseBody({ email: 'timeout@clasptek.test' }) });
    await adminHandler(r1.req, r1.res);
    assert.strictEqual(r1.res.statusCode, 504);
    assert.strictEqual(r1.res.getJson().code, 'AUTH_PROVISION_UNCERTAIN');
    assert.strictEqual(s.authPostCalls, 1);

    // Retry with same key -> 409 PROVISION_IN_PROGRESS_OR_UNCERTAIN, 0 extra GoTrue calls
    const r2 = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': key }, body: baseBody({ email: 'timeout@clasptek.test' }) });
    await adminHandler(r2.req, r2.res);
    assert.strictEqual(r2.res.statusCode, 409);
    assert.strictEqual(r2.res.getJson().code, 'PROVISION_IN_PROGRESS_OR_UNCERTAIN');
    assert.strictEqual(r2.res.getJson().operationState, 'UNCERTAIN');
    assert.strictEqual(s.authPostCalls, 1);
  });

  await test('10_ProcessInterruptionAfterDurableReservationBlocksRetry', async () => {
    const s = createStore(); s.attach();
    const key = 'fr08-interrupt-res-01';
    const kHash = crypto.createHash('sha256').update(key).digest('hex');
    const aHash = crypto.createHash('sha256').update(ADMIN_1).digest('hex').slice(0, 16);
    const reqHash = crypto.createHash('sha256').update(JSON.stringify({ email: 'int@clasptek.test', fullName: 'Ada Lovelace', role: 'STAFF', employeeType: 'staff', employeeId: null })).digest('hex').slice(0, 24);
    const opId = `idemp_prov_${TENANT_A}_${kHash.slice(0, 32)}`;
    s.idemp.set(opId, { id: opId, tenant_id: TENANT_A, idempotency_key: `provision_user_${kHash}`, resource_type: 'provision_user_operation', resource_id: `actor:${aHash}|req:${reqHash}|state:RESERVED|email:int@clasptek.test` });

    const r = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': key }, body: baseBody({ email: 'int@clasptek.test' }) });
    await adminHandler(r.req, r.res);
    assert.strictEqual(r.res.statusCode, 409);
    assert.strictEqual(r.res.getJson().code, 'PROVISION_IN_PROGRESS_OR_UNCERTAIN');
    assert.strictEqual(s.authPostCalls, 0);
  });

  await test('11_12_13_14_PartialFailuresRollBackOrQuarantineWithoutActiveAccess', async () => {
    // 11: Personnel insert failure -> clean rollback (reservation released, auth deleted)
    const s1 = createStore(); s1.attach();
    s1.setHooks({ personnelPost: async () => ({ status: 500, body: { message: 'db err' } }) });
    const r11 = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': 'fr08-pers-fail-01' }, body: baseBody({ email: 'pf@clasptek.test' }) });
    await adminHandler(r11.req, r11.res);
    assert.strictEqual(r11.res.statusCode, 500);
    assert.strictEqual(s1.authUsers.size, 0);
    assert.strictEqual(
      [...s1.idemp.values()].some((r) => r.resource_type === 'provision_user_operation'),
      false,
      'Operation reservation must be released after clean personnel-insert rollback'
    );

    // 12: Membership insert failure -> clean rollback, hasActiveAccess=false
    const s2 = createStore(); s2.attach();
    s2.setHooks({ membershipPost: async () => ({ status: 403, body: { message: 'rls' } }) });
    const r12 = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': 'fr08-mem-fail-01' }, body: baseBody({ email: 'mf@clasptek.test' }) });
    await adminHandler(r12.req, r12.res);
    assert.strictEqual(r12.res.statusCode, 500);
    assert.strictEqual(r12.res.getJson().hasActiveAccess, false);
    assert.strictEqual(s2.authUsers.size, 0);

    // 13 & 14: Audit RPC failure + auth delete failure -> quarantined suspended, hasActiveAccess=false, reconciliation marker persisted
    const s3 = createStore(); s3.attach();
    s3.setHooks({
      activateRpc: async () => ({ status: 500, body: { message: 'audit down' } }),
      authDelete: async () => ({ status: 500, body: { message: 'gotrue down' } }),
    });
    const r14 = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': 'fr08-quad-fail-01' }, body: baseBody({ email: 'qf@clasptek.test' }) });
    await adminHandler(r14.req, r14.res);
    const out14 = r14.res.getJson();
    assert.strictEqual(r14.res.statusCode, 500);
    assert.strictEqual(out14.code, 'AUDIT_LOG_FAILED_AFTER_PROVISION');
    assert.strictEqual(out14.hasActiveAccess, false);
    assert.strictEqual(out14.quarantinedMembership, true);
    assert.strictEqual(out14.membershipStatus, 'suspended');
    assert([...s3.idemp.values()].some((r) => r.resource_type === 'provision_reconciliation_required'));
  });

  await test('16_ReactivateUserAccessCannotActivateInvitedMemberships', async () => {
    const filterLogs = [];
    const mod = loadPersonnelQueriesMocked(filterLogs);
    const out = await mod.reactivateUserAccess(TENANT_A, { id: ADMIN_1, role: 'Super Admin' }, 'u-invited-1');
    assert.strictEqual(out.success, false);
    assert(filterLogs.length === 1 && filterLogs[0].some(([k, v]) => k === 'status' && v === 'suspended'), 'Must filter .eq("status","suspended")');
  });

  await test('17_PreExistingProfileReturns409ZeroDeletes', async () => {
    const s = createStore(); s.attach();
    s.profiles.set('existing-u-1', { id: 'existing-u-1', email: 'exists@clasptek.test' });
    const r = makeReqRes({ headers: { authorization: `Bearer ${FAKE_JWT_1}`, 'x-tenant-id': TENANT_A, 'x-idempotency-key': 'fr08-exists-key-01' }, body: baseBody({ email: 'exists@clasptek.test' }) });
    await adminHandler(r.req, r.res);
    assert.strictEqual(r.res.statusCode, 409);
    assert.strictEqual(r.res.getJson().code, 'USER_EXISTS');
    assert.strictEqual(s.authDeleteCalls, 0);
  });

  await test('18_All4LegacyHtmlCallersByteIdenticalAndSendXIdempotencyKey', () => {
    const hashes = new Set();
    for (const rel of ['index.html', 'clasptek_invoice_system.html', 'public/index.html', 'public/clasptek_invoice_system.html']) {
      const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      hashes.add(crypto.createHash('sha256').update(txt).digest('hex'));
      assert(txt.includes("'X-Idempotency-Key': staffIdempKey"), `staff key missing in ${rel}`);
      assert(txt.includes("'X-Idempotency-Key': facIdempKey"), `fac key missing in ${rel}`);
      assert(txt.includes('delete window.__clasptekProvKeys.staff'), `staff clear missing in ${rel}`);
      assert(txt.includes('delete window.__clasptekProvKeys.fac'), `fac clear missing in ${rel}`);
    }
    assert.strictEqual(hashes.size, 1, 'All 4 legacy HTML files must stay byte-identical');
  });

  console.log(`\nFR08_PROVISIONING_IDEMPOTENCY_SUMMARY|PASSED=${passed}|FAILED=${failed}`);
  if (failed > 0) process.exit(1);
})();
