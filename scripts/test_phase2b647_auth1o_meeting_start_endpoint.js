'use strict';

/**
 * scripts/test_phase2b647_auth1o_meeting_start_endpoint.js
 * Offline behavioral regression suite for CLASPTEK Phase 2B.6.47 (AUTH-1O / F-46-01):
 * Exercises actual production route handlers (app/api/meetings/action/route.ts,
 * app/api/meetings/join/route.ts, app/api/meetings/create/route.ts), shared helper
 * (lib/meetings/provider-readiness.ts), real LiveKitService config checks (lib/meetings/sfu.ts),
 * and real verifyFacilitatorMeetingAccess() (lib/meetings/queries.ts) using controlled offline mocks.
 *
 * DISCLAIMER: Offline mocked persistence & offline provider configuration tests ONLY.
 * Does NOT prove live LiveKit/Google Meet APIs, live PostgreSQL RLS, or cross-instance concurrency.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const ts = require('typescript');

const ROOT = process.cwd();
let passed = 0;
let failed = 0;
const failures = [];

function sha256File(relPath) {
  const buf = fs.readFileSync(path.join(ROOT, relPath));
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

function assert(id, desc, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${id}: ${desc}`);
  } else {
    failed++;
    const msg = detail ? `${desc} — ${detail}` : desc;
    failures.push({ id, msg });
    console.log(`  [FAIL] ${id}: ${msg}`);
  }
}

function loadTsModule(relPath, mocks = {}) {
  const fullPath = path.join(ROOT, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
    fileName: fullPath,
  }).outputText;

  const mod = new Module(fullPath, module);
  mod.filename = fullPath;
  mod.paths = Module._nodeModulePaths(path.dirname(fullPath));

  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    if (request === 'next/server') {
      return {
        NextResponse: {
          json: (body, init) => ({ status: (init && init.status) || 200, body }),
        },
      };
    }
    if (request.startsWith('@/')) {
      const sub = request.slice(2);
      const candidates = [
        path.join(ROOT, `${sub}.ts`),
        path.join(ROOT, `${sub}.tsx`),
        path.join(ROOT, sub, 'index.ts'),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) {
          return loadTsModule(path.relative(ROOT, c), mocks);
        }
      }
    }
    return origLoad.apply(this, arguments);
  };

  try {
    mod._compile(transpiled, fullPath);
  } finally {
    Module._load = origLoad;
  }
  return mod.exports;
}

/**
 * Controlled in-memory Supabase query mock supporting verifyFacilitatorMeetingAccess()
 * queries on personnel, cohorts, and training_sessions without touching real DB.
 */
function createMockSupabase({ personnelRow = null, cohortRow = null, sessionRows = [] } = {}) {
  const queriedTables = [];
  function makeBuilder(table) {
    queriedTables.push(table);
    const state = { filters: {} };
    const builder = {
      select: () => builder,
      eq: (col, val) => {
        state.filters[col] = val;
        return builder;
      },
      limit: () => {
        if (table === 'training_sessions') {
          const matched = sessionRows.filter(
            (r) =>
              (!state.filters.cohort_id || r.cohort_id === state.filters.cohort_id) &&
              (!state.filters.facilitator_id || r.facilitator_id === state.filters.facilitator_id) &&
              (!state.filters.tenant_id || r.tenant_id === state.filters.tenant_id)
          );
          return Promise.resolve({ data: matched, error: null });
        }
        return Promise.resolve({ data: [], error: null });
      },
      maybeSingle: () => {
        if (table === 'personnel') {
          if (
            personnelRow &&
            (!state.filters.user_id || personnelRow.user_id === state.filters.user_id) &&
            (!state.filters.tenant_id || personnelRow.tenant_id === state.filters.tenant_id)
          ) {
            return Promise.resolve({ data: personnelRow, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        }
        if (table === 'cohorts') {
          if (
            cohortRow &&
            (!state.filters.id || cohortRow.id === state.filters.id) &&
            (!state.filters.lead_facilitator_id || cohortRow.lead_facilitator_id === state.filters.lead_facilitator_id) &&
            (!state.filters.tenant_id || cohortRow.tenant_id === state.filters.tenant_id)
          ) {
            return Promise.resolve({ data: cohortRow, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        }
        if (table === 'training_sessions') {
          const found = sessionRows.find(
            (r) =>
              (!state.filters.id || r.id === state.filters.id) &&
              (!state.filters.facilitator_id || r.facilitator_id === state.filters.facilitator_id) &&
              (!state.filters.tenant_id || r.tenant_id === state.filters.tenant_id)
          );
          return Promise.resolve({ data: found || null, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      },
    };
    return builder;
  }
  return {
    queriedTables,
    from: (table) => makeBuilder(table),
  };
}

async function run() {
  console.log('========================================================================');
  console.log(' CLASPTEK PHASE 2B.6.47 (AUTH-1O) — F-46-01 MEETING START REMEDIATION');
  console.log('========================================================================');

  // Phase 2B.6.64 (AUTH-25 / R-11): Historical Markdown & pre-merge SHA-256 bookkeeping removed for clean-branch CI independence.

  // Load real verifyFacilitatorMeetingAccess from lib/meetings/queries.ts
  const realQueries = loadTsModule('lib/meetings/queries.ts', {
    '@/lib/auth/server': { getAuthoritativeSession: async () => null },
    '@/lib/supabase/server': { createServerClient: async () => ({}), createSupabaseServiceClient: () => ({}) },
  });

  const baseMeeting = {
    id: 'mtg_1',
    publicId: 'mtg-pub-1',
    tenantId: 'ten_1',
    cohortId: 'coh_1',
    trainingSessionId: 'ts_1',
    facilitatorId: 'per_fac_1',
    title: 'Super Admin Cohort Session',
    status: 'SCHEDULED',
    sfuProvider: 'livekit',
    providerRoomUrl: null,
    recordingStatus: 'NOT_STARTED',
    deletedAt: null,
    settings: {},
  };

  function loadActionHarness({
    role = 'Super Admin',
    tenantId = 'ten_1',
    userId = 'u_1',
    meeting = baseMeeting,
    supabaseMock = createMockSupabase(),
    useRealSfu = false,
    sfuFactory = null,
    updateRes = { success: true, alreadyLive: false, error: null },
  } = {}) {
    const statusUpdates = [];
    const sfuCalls = [];
    const events = [];
    let currentStatus = meeting.status;

    const mocks = {
      '@/lib/auth/server': {
        getAuthoritativeSession: async () => ({
          user: { id: userId, email: 'user@clasptek.org' },
          role,
          tenantId,
        }),
      },
      '@/lib/supabase/server': {
        createServerClient: async () => supabaseMock,
      },
      '@/lib/meetings/queries': {
        getMeetingById: async () => ({ data: { ...meeting, status: currentStatus }, error: null }),
        verifyFacilitatorMeetingAccess: realQueries.verifyFacilitatorMeetingAccess,
        updateMeetingStatus: async (id, st) => {
          events.push(`updateMeetingStatus:${st}`);
          statusUpdates.push({ id, status: st });
          if (updateRes.success) currentStatus = st;
          return updateRes;
        },
        checkMeetingDependencies: async () => ({ canDelete: true, dependencies: [] }),
        deleteMeetingSafe: async () => ({ success: true, error: null }),
      },
    };

    if (!useRealSfu) {
      mocks['@/lib/meetings/sfu'] = {
        getSFUService: () => {
          events.push('getSFUService');
          sfuCalls.push('getSFUService');
          if (sfuFactory) return sfuFactory();
          return {
            createRoom: async (params) => {
              events.push('createRoom');
              sfuCalls.push({ method: 'createRoom', params });
              return { success: true, provider: 'livekit', roomId: params.roomId };
            },
            generateParticipantToken: async () => {
              sfuCalls.push('generateParticipantToken');
              return { token: 'should_not_mint_on_start' };
            },
          };
        },
      };
    }

    const route = loadTsModule('app/api/meetings/action/route.ts', mocks);
    return { route, statusUpdates, sfuCalls, events, getStatus: () => currentStatus };
  }

  const startReq = (actionName = 'START_MEETING', meetingId = 'mtg_1') => ({
    url: 'http://localhost/api/meetings/action',
    json: async () => ({ action: actionName, meetingId }),
  });

  // ---------------------------------------------------------------------------
  // 2. SCOPE H: 21 BEHAVIORAL SCENARIOS FOR ACTION START_MEETING / START
  // ---------------------------------------------------------------------------
  console.log('\n[2] Scope H — Action START_MEETING / START Behavioral Scenarios (21 Scenarios)');

  // S01. Missing provider -> 400 PROVIDER_REQUIRED, 0 updates, 0 SFU calls
  {
    const h = loadActionHarness({ meeting: { ...baseMeeting, sfuProvider: '' } });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S01-START-MISSING-PROVIDER',
      'START with missing provider -> 400 PROVIDER_REQUIRED, 0 status updates, status unchanged',
      r.status === 400 && r.body.error === 'PROVIDER_REQUIRED' && h.statusUpdates.length === 0 && h.sfuCalls.length === 0 && h.getStatus() === 'SCHEDULED'
    );
  }

  // S02. Unsupported provider -> 400 PROVIDER_UNSUPPORTED, 0 updates, 0 SFU calls (also test START alias)
  {
    const h = loadActionHarness({ meeting: { ...baseMeeting, sfuProvider: 'unknown' } });
    const r = await h.route.POST(startReq('START'));
    assert(
      'S02-START-UNSUPPORTED-PROVIDER',
      'START with unsupported provider -> 400 PROVIDER_UNSUPPORTED, 0 status updates, status unchanged',
      r.status === 400 && r.body.error === 'PROVIDER_UNSUPPORTED' && h.statusUpdates.length === 0 && h.sfuCalls.length === 0 && h.getStatus() === 'SCHEDULED'
    );
  }

  // S03. Missing required Google Meet URL -> 400 NO_MEETING_URL, 0 updates, 0 SFU calls
  {
    const h = loadActionHarness({ meeting: { ...baseMeeting, sfuProvider: 'google_meet', providerRoomUrl: '' } });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S03-START-MISSING-GMEET-URL',
      'START with missing Google Meet URL -> 400 NO_MEETING_URL, 0 status updates, 0 SFU calls',
      r.status === 400 && r.body.error === 'NO_MEETING_URL' && h.statusUpdates.length === 0 && h.sfuCalls.length === 0 && h.getStatus() === 'SCHEDULED'
    );
  }

  // S04. Invalid Google Meet URL -> 400 INVALID_MEETING_URL, 0 updates, 0 SFU calls
  {
    const h = loadActionHarness({ meeting: { ...baseMeeting, sfuProvider: 'google_meet', providerRoomUrl: 'https://evil.example.com/abc' } });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S04-START-INVALID-GMEET-URL',
      'START with invalid Google Meet URL -> 400 INVALID_MEETING_URL, 0 status updates, 0 SFU calls',
      r.status === 400 && r.body.error === 'INVALID_MEETING_URL' && h.statusUpdates.length === 0 && h.sfuCalls.length === 0 && h.getStatus() === 'SCHEDULED'
    );
  }

  // S05. Missing required LiveKit configuration (REAL lib/meetings/sfu.ts with unset env vars!) -> 503 SERVICE_UNCONFIGURED, 0 updates, no secret leak
  {
    const envKeys = ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'VERCEL_ENV', 'CLASPTEK_ENV', 'LIVEKIT_MOCK_ENABLED', 'STAGING_LIVEKIT_ALLOW_LIVE'];
    const savedEnv = {};
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    try {
      const h = loadActionHarness({ useRealSfu: true });
      const r = await h.route.POST(startReq('START_MEETING'));
      const serialized = JSON.stringify(r.body);
      const noLeak = !serialized.includes('LIVEKIT_API_SECRET') && !serialized.includes('LIVEKIT_API_KEY') && !r.body.token;
      assert(
        'S05-START-MISSING-LIVEKIT-CONFIG-REAL-SFU',
        'START with missing LiveKit config (real sfu.ts) -> 503 SERVICE_UNCONFIGURED, 0 updates, zero secret/key leak',
        r.status === 503 && r.body.error === 'SERVICE_UNCONFIGURED' && h.statusUpdates.length === 0 && h.getStatus() === 'SCHEDULED' && noLeak
      );
    } finally {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  }

  // S06. Valid LiveKit configuration -> readiness passes BEFORE updateMeetingStatus('mtg_1', 'LIVE'), 0 tokens minted
  {
    const h = loadActionHarness({ meeting: { ...baseMeeting, sfuProvider: 'livekit' } });
    const r = await h.route.POST(startReq('START_MEETING'));
    const ordered =
      h.events.indexOf('getSFUService') >= 0 &&
      h.events.indexOf('createRoom') > h.events.indexOf('getSFUService') &&
      h.events.indexOf('updateMeetingStatus:LIVE') > h.events.indexOf('createRoom');
    const noTokenMinted = !h.sfuCalls.includes('generateParticipantToken') && !r.body.token;
    assert(
      'S06-START-VALID-LIVEKIT',
      'START with valid LiveKit config -> readiness runs before updateMeetingStatus(mtg_1, LIVE), 200, no token minted',
      r.status === 200 && r.body.success === true && h.statusUpdates.length === 1 && h.statusUpdates[0].id === 'mtg_1' && h.statusUpdates[0].status === 'LIVE' && ordered && noTokenMinted
    );
  }

  // S07. Valid Google Meet configuration -> URL validated, 0 SFU calls, updateMeetingStatus('mtg_1', 'LIVE'), 200
  {
    const h = loadActionHarness({
      meeting: { ...baseMeeting, sfuProvider: 'google_meet', providerRoomUrl: 'https://meet.google.com/abc-defg-hij' },
    });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S07-START-VALID-GMEET',
      'START with valid Google Meet URL -> 0 LiveKit calls, updateMeetingStatus(mtg_1, LIVE), HTTP 200',
      r.status === 200 && r.body.success === true && h.sfuCalls.length === 0 && h.statusUpdates.length === 1 && h.statusUpdates[0].id === 'mtg_1' && h.statusUpdates[0].status === 'LIVE'
    );
  }

  // S08. Provider validation failure (preview LiveKit denied) -> 503, 0 LIVE transitions, zero credential leak
  {
    const h = loadActionHarness({
      sfuFactory: () => ({
        createRoom: async () => {
          const e = new Error('LIVEKIT_PREVIEW_DENIED: secret_key_XYZ_never_leak');
          e.code = 'LIVEKIT_PREVIEW_DENIED';
          e.statusCode = 503;
          throw e;
        },
      }),
    });
    const r = await h.route.POST(startReq('START_MEETING'));
    const serialized = JSON.stringify(r.body);
    assert(
      'S08-START-PROVIDER-VALIDATION-FAIL',
      'START with provider readiness failure -> 503 LIVEKIT_PREVIEW_DENIED, 0 status updates, error message sanitized',
      r.status === 503 && r.body.error === 'LIVEKIT_PREVIEW_DENIED' && h.statusUpdates.length === 0 && h.getStatus() === 'SCHEDULED' && !serialized.includes('secret_key_XYZ')
    );
  }

  // S09. DB update failure -> 409, no false success, no credentials/tokens leaked
  {
    const h = loadActionHarness({
      updateRes: { success: false, code: 'UPDATE_FAILED', error: 'DB write failed' },
    });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S09-START-DB-UPDATE-FAIL',
      'START with DB update failure -> HTTP 409, success !== true, status stays SCHEDULED, no token leaked',
      r.status === 409 && !r.body.success && r.body.code === 'UPDATE_FAILED' && h.statusUpdates.length === 1 && h.getStatus() === 'SCHEDULED' && !r.body.token
    );
  }

  // S10. Already-LIVE meeting -> idempotent HTTP 200 with alreadyLive: true
  {
    const h = loadActionHarness({
      meeting: { ...baseMeeting, status: 'LIVE' },
      updateRes: { success: true, alreadyLive: true, error: null },
    });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S10-START-ALREADY-LIVE-IDEMPOTENT',
      'START on already-LIVE meeting -> HTTP 200, alreadyLive: true',
      r.status === 200 && r.body.success === true && r.body.alreadyLive === true && h.statusUpdates.length === 1
    );
  }

  // S11. COMPLETED meeting -> denied 409 MEETING_ENDED, 0 updates, 0 SFU calls
  {
    const h = loadActionHarness({ meeting: { ...baseMeeting, status: 'COMPLETED' } });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S11-START-COMPLETED-DENIED',
      'START on COMPLETED meeting -> HTTP 409 MEETING_ENDED, 0 status updates, 0 SFU calls',
      r.status === 409 && r.body.code === 'MEETING_ENDED' && h.statusUpdates.length === 0 && h.sfuCalls.length === 0
    );
  }

  // S12. CANCELLED meeting -> denied 409 MEETING_CANCELLED, 0 updates, 0 SFU calls
  {
    const h = loadActionHarness({ meeting: { ...baseMeeting, status: 'CANCELLED' } });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S12-START-CANCELLED-DENIED',
      'START on CANCELLED meeting -> HTTP 409 MEETING_CANCELLED, 0 status updates, 0 SFU calls',
      r.status === 409 && r.body.code === 'MEETING_CANCELLED' && h.statusUpdates.length === 0 && h.sfuCalls.length === 0
    );
  }

  // S13. Unauthorized Facilitator (real verifyFacilitatorMeetingAccess) -> 403, 0 updates, 0 SFU calls, 0 students/enquiries queries
  {
    const sb = createMockSupabase({
      personnelRow: { id: 'per_other', user_id: 'u_fac', tenant_id: 'ten_1', employment_status: 'active' },
    });
    const h = loadActionHarness({ role: 'Facilitator', userId: 'u_fac', supabaseMock: sb });
    const r = await h.route.POST(startReq('START_MEETING'));
    const dec2Safe = !sb.queriedTables.includes('students') && !sb.queriedTables.includes('crm_intake_applications') && !sb.queriedTables.includes('meeting_participants');
    assert(
      'S13-START-UNAUTH-FAC',
      'Unauthorized Facilitator START (real auth helper) -> HTTP 403, 0 updates, 0 SFU calls, DEC-2 safe',
      r.status === 403 && h.statusUpdates.length === 0 && h.sfuCalls.length === 0 && dec2Safe
    );
  }

  // S14–S16. Deactivated, Suspended, Terminated Facilitators (real verifyFacilitatorMeetingAccess) -> 403, 0 updates, 0 SFU calls
  for (const [id, empStatus, label] of [
    ['S14-START-DEACTIVATED-FAC', 'inactive', 'Deactivated'],
    ['S15-START-SUSPENDED-FAC', 'suspended', 'Suspended'],
    ['S16-START-TERMINATED-FAC', 'terminated', 'Terminated'],
  ]) {
    const sb = createMockSupabase({
      personnelRow: { id: 'per_fac_1', user_id: 'u_fac', tenant_id: 'ten_1', employment_status: empStatus },
    });
    const h = loadActionHarness({ role: 'Facilitator', userId: 'u_fac', supabaseMock: sb });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      id,
      `${label} Facilitator START (real auth helper, employment_status=${empStatus}) -> HTTP 403, 0 updates, 0 SFU calls`,
      r.status === 403 && h.statusUpdates.length === 0 && h.sfuCalls.length === 0
    );
  }

  // S17. Authorized Cohort-Lead Facilitator START (real verifyFacilitatorMeetingAccess) -> 200, 1 update
  {
    const sb = createMockSupabase({
      personnelRow: { id: 'per_lead', user_id: 'u_lead', tenant_id: 'ten_1', employment_status: 'active' },
      cohortRow: { id: 'coh_1', lead_facilitator_id: 'per_lead', tenant_id: 'ten_1' },
    });
    const h = loadActionHarness({
      role: 'Facilitator',
      userId: 'u_lead',
      meeting: { ...baseMeeting, facilitatorId: 'per_someone_else' },
      supabaseMock: sb,
    });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S17-START-COHORT-LEAD-FAC',
      'Authorized cohort-lead Facilitator START (real auth helper) -> HTTP 200, 1 update to LIVE',
      r.status === 200 && r.body.success === true && h.statusUpdates.length === 1 && h.statusUpdates[0].status === 'LIVE'
    );
  }

  // S18. Authorized Session-Assigned Facilitator START (real verifyFacilitatorMeetingAccess) -> 200, 1 update
  {
    const sb = createMockSupabase({
      personnelRow: { id: 'per_sess', user_id: 'u_sess', tenant_id: 'ten_1', employment_status: 'active' },
      sessionRows: [{ id: 'ts_1', cohort_id: 'coh_1', facilitator_id: 'per_sess', tenant_id: 'ten_1' }],
    });
    const h = loadActionHarness({
      role: 'Facilitator',
      userId: 'u_sess',
      meeting: { ...baseMeeting, facilitatorId: 'per_someone_else' },
      supabaseMock: sb,
    });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S18-START-SESSION-ASSIGNED-FAC',
      'Authorized session-assigned Facilitator START (real auth helper) -> HTTP 200, 1 update to LIVE',
      r.status === 200 && r.body.success === true && h.statusUpdates.length === 1 && h.statusUpdates[0].status === 'LIVE'
    );
  }

  // S19. Cross-tenant START -> 404, 0 updates, 0 SFU calls
  {
    const h = loadActionHarness({ meeting: { ...baseMeeting, tenantId: 'ten_OTHER' } });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S19-START-CROSS-TENANT-DENIED',
      'Cross-tenant START -> HTTP 404, 0 status updates, 0 SFU calls',
      r.status === 404 && h.statusUpdates.length === 0 && h.sfuCalls.length === 0
    );
  }

  // S20. Finance Manager START -> 200, 1 update (existing permission preserved)
  {
    const h = loadActionHarness({ role: 'Finance Manager' });
    const r = await h.route.POST(startReq('START_MEETING'));
    assert(
      'S20-START-FINANCE-MANAGER-PRESERVED',
      'Finance Manager START -> HTTP 200, 1 update to LIVE (permission preserved)',
      r.status === 200 && r.body.success === true && h.statusUpdates.length === 1 && h.statusUpdates[0].status === 'LIVE'
    );
  }

  // S21. Facilitator CREATE, CANCEL, DELETE remain strictly denied (DEC-41-03)
  {
    const createMod = loadTsModule('app/api/meetings/create/route.ts', {
      '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u_fac' }, role: 'Facilitator', tenantId: 'ten_1' }) },
      '@/lib/supabase/server': { createServerClient: async () => ({}) },
      '@/lib/meetings/sfu': { getSFUService: () => ({}) },
      '@/lib/meetings/queries': { saveMeetingRecord: async () => ({ success: true, error: null }) },
    });
    const h = loadActionHarness({ role: 'Facilitator', userId: 'u_fac' });
    const rCreate = await createMod.POST({ json: async () => ({ title: 'X', provider: 'livekit' }) });
    const rCancel = await h.route.POST({ url: 'http://localhost/api/meetings/action', json: async () => ({ action: 'CANCEL_MEETING', meetingId: 'mtg_1' }) });
    const rDelete = await h.route.POST({ url: 'http://localhost/api/meetings/action', json: async () => ({ action: 'DELETE_MEETING', meetingId: 'mtg_1' }) });
    assert(
      'S21-FAC-CREATE-CANCEL-DELETE-DENIED',
      'Facilitator CREATE (403), CANCEL (403), and DELETE (403) remain strictly denied',
      rCreate.status === 403 && rCancel.status === 403 && rDelete.status === 403 && h.statusUpdates.length === 0
    );
  }

  // ---------------------------------------------------------------------------
  // 3. JOIN ENDPOINT PHASE 2B.6.45 REGRESSION PRESERVATION (SHARED HELPER)
  // ---------------------------------------------------------------------------
  console.log('\n[3] Join Endpoint Phase 2B.6.45 Regression Preservation');

  function loadJoinHarness({ meeting = baseMeeting, updateRes = { success: true, error: null }, sfuImpl = null } = {}) {
    const statusUpdates = [];
    const route = loadTsModule('app/api/meetings/join/route.ts', {
      '@/lib/auth/server': {
        getAuthoritativeSession: async () => ({
          user: { id: 'u_admin', email: 'admin@clasptek.org', user_metadata: { full_name: 'Admin' } },
          role: 'Super Admin',
          tenantId: 'ten_1',
        }),
      },
      '@/lib/supabase/server': { createServerClient: async () => ({}) },
      '@/lib/meetings/recording-service': {
        registerMeetingParticipant: async () => ({ canPublish: true, requiresConsent: false }),
      },
      '@/lib/meetings/sfu': {
        getSFUService: () =>
          sfuImpl || {
            generateParticipantToken: async () => ({ token: 'tok_livekit_ok', serverUrl: 'wss://lk.local' }),
          },
      },
      '@/lib/meetings/queries': {
        getMeetingById: async () => ({ data: meeting, error: null }),
        verifyFacilitatorMeetingAccess: realQueries.verifyFacilitatorMeetingAccess,
        updateMeetingStatus: async (id, st) => {
          statusUpdates.push({ id, status: st });
          return updateRes;
        },
      },
    });
    return { route, statusUpdates };
  }

  // J01. Join invalid Google Meet URL via shared helper -> 400 INVALID_MEETING_URL, 0 updates
  {
    const j = loadJoinHarness({ meeting: { ...baseMeeting, sfuProvider: 'google_meet', providerRoomUrl: 'https://evil.example.com/bad' } });
    const r = await j.route.POST({ json: async () => ({ meetingId: 'mtg_1' }) });
    assert(
      'J01-JOIN-INVALID-GMEET-URL',
      'Join endpoint rejects invalid Google Meet URL via shared helper (400, 0 updates)',
      r.status === 400 && r.body.error === 'INVALID_MEETING_URL' && j.statusUpdates.length === 0
    );
  }

  // J02. Join Google Meet DB update failure -> 409, NO redirectUrl leaked
  {
    const j = loadJoinHarness({
      meeting: { ...baseMeeting, sfuProvider: 'google_meet', providerRoomUrl: 'https://meet.google.com/abc-defg-hij' },
      updateRes: { success: false, code: 'UPDATE_FAILED', error: 'DB error' },
    });
    const r = await j.route.POST({ json: async () => ({ meetingId: 'mtg_1' }) });
    assert(
      'J02-JOIN-GMEET-DB-FAIL-NO-URL-LEAK',
      'Join Google Meet DB failure -> HTTP 409 & no redirectUrl leaked',
      r.status === 409 && !r.body.redirectUrl && j.statusUpdates.length === 1
    );
  }

  // J03. Join LiveKit token failure -> 503, 0 updates
  {
    const j = loadJoinHarness({
      sfuImpl: {
        generateParticipantToken: async () => {
          const e = new Error('LiveKit unavailable');
          e.code = 'PROVIDER_INIT_FAILED';
          e.statusCode = 503;
          throw e;
        },
      },
    });
    const r = await j.route.POST({ json: async () => ({ meetingId: 'mtg_1' }) });
    assert(
      'J03-JOIN-LIVEKIT-TOKEN-FAIL',
      'Join LiveKit token failure -> HTTP 503 & 0 status updates',
      r.status === 503 && j.statusUpdates.length === 0
    );
  }

  // J04. Join LiveKit DB update failure -> 409, NO token leaked
  {
    const j = loadJoinHarness({
      updateRes: { success: false, code: 'UPDATE_FAILED', error: 'DB error' },
    });
    const r = await j.route.POST({ json: async () => ({ meetingId: 'mtg_1' }) });
    assert(
      'J04-JOIN-LIVEKIT-DB-FAIL-NO-TOKEN-LEAK',
      'Join LiveKit DB failure -> HTTP 409 & no token leaked',
      r.status === 409 && !r.body.token && j.statusUpdates.length === 1
    );
  }

  console.log('\n========================================================================');
  console.log(` PHASE 2B.6.47 (AUTH-1O) RESULT: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log(' DISCLAIMER: Offline mocked persistence & offline provider checks ONLY.');
  console.log(' Does NOT prove live LiveKit/Google Meet APIs or cross-instance DB concurrency.');
  console.log('========================================================================');

  if (failed > 0) {
    console.log('\nFAILURES:');
    for (const f of failures) console.log(` - ${f.id}: ${f.msg}`);
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Unhandled test error:', err);
  process.exit(1);
});
