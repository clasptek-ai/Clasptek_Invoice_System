'use strict';

/**
 * scripts/test_phase2b645_auth1m_meeting_join_lifecycle.js
 * Offline behavioral regression suite for CLASPTEK Phase 2B.6.45 (AUTH-1M / F-44-02):
 * Covers all 20 required Scope H scenarios against actual production handlers
 * (app/api/meetings/join/route.ts, app/api/meetings/action/route.ts, app/api/meetings/create/route.ts).
 *
 * DISCLAIMER: Offline mocked persistence & mocked provider tests ONLY.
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

async function run() {
  console.log('========================================================================');
  console.log(' CLASPTEK PHASE 2B.6.45 (AUTH-1M) — MEETING JOIN LIFECYCLE TEST SUITE');
  console.log('========================================================================');

  // Phase 2B.6.64 (AUTH-25 / R-11): Historical Markdown & pre-merge SHA-256 bookkeeping removed for clean-branch CI independence.

  // ---------------------------------------------------------------------------
  // 2. SCOPE H: 20 BEHAVIORAL MEETING JOIN & LIFECYCLE SCENARIOS (MOCKED)
  // ---------------------------------------------------------------------------
  console.log('\n[2] Scope H — Meeting Join Lifecycle, Ordering & Authorization (20 Scenarios)');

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
  };

  function loadJoinRoute({
    role = 'Facilitator',
    tenantId = 'ten_1',
    meeting = baseMeeting,
    facAuth = { authorized: true, personnelId: 'per_fac_1', assignmentSource: 'DIRECT' },
    updateRes = { success: true, alreadyLive: false, error: null },
    sfuImpl = {
      generateParticipantToken: async () => ({ token: 'jwt_tok_123', serverUrl: 'wss://staging-lk.local' }),
    },
  }) {
    const statusUpdates = [];
    const route = loadTsModule('app/api/meetings/join/route.ts', {
      '@/lib/auth/server': {
        getAuthoritativeSession: async () => ({
          user: { id: 'u_1', email: 'fac@clasptek.org', user_metadata: { full_name: 'Fac One' } },
          role,
          tenantId,
        }),
      },
      '@/lib/supabase/server': {
        createServerClient: async () => ({}),
      },
      '@/lib/meetings/sfu': {
        getSFUService: () => sfuImpl,
      },
      '@/lib/meetings/recording-service': {
        registerMeetingParticipant: async () => ({ canPublish: true, requiresConsent: false }),
      },
      '@/lib/meetings/queries': {
        getMeetingById: async () => ({ data: meeting, error: null }),
        verifyFacilitatorMeetingAccess: async () => facAuth,
        updateMeetingStatus: async (id, st) => {
          statusUpdates.push({ id, status: st });
          return updateRes;
        },
      },
    });
    return { route, statusUpdates };
  }

  const req = () => ({ json: async () => ({ meetingId: 'mtg_1' }) });

  // 1. Missing provider configuration -> 400, 0 LIVE transitions
  {
    const { route, statusUpdates } = loadJoinRoute({ meeting: { ...baseMeeting, sfuProvider: '' } });
    const r = await route.POST(req());
    assert('H01-MISSING-PROVIDER', 'Missing provider -> HTTP 400 PROVIDER_REQUIRED & 0 updateMeetingStatus calls', r.status === 400 && r.body.error === 'PROVIDER_REQUIRED' && statusUpdates.length === 0);
  }

  // 2. Unsupported provider -> 400, 0 LIVE transitions
  {
    const { route, statusUpdates } = loadJoinRoute({ meeting: { ...baseMeeting, sfuProvider: 'zoom_legacy' } });
    const r = await route.POST(req());
    assert('H02-UNSUPPORTED-PROVIDER', 'Unsupported provider -> HTTP 400 PROVIDER_UNSUPPORTED & 0 updateMeetingStatus calls', r.status === 400 && r.body.error === 'PROVIDER_UNSUPPORTED' && statusUpdates.length === 0);
  }

  // 3. Missing Google Meet URL -> 400, 0 LIVE transitions
  {
    const { route, statusUpdates } = loadJoinRoute({ meeting: { ...baseMeeting, sfuProvider: 'google_meet', providerRoomUrl: '' } });
    const r = await route.POST(req());
    assert('H03-MISSING-URL', 'Missing Google Meet URL -> HTTP 400 NO_MEETING_URL & 0 updateMeetingStatus calls', r.status === 400 && r.body.error === 'NO_MEETING_URL' && statusUpdates.length === 0);
  }

  // 4. Invalid Google Meet URL -> 400, 0 LIVE transitions
  {
    const { route, statusUpdates } = loadJoinRoute({ meeting: { ...baseMeeting, sfuProvider: 'google_meet', providerRoomUrl: 'https://evil.example.com/abc' } });
    const r = await route.POST(req());
    assert('H04-INVALID-URL', 'Invalid Google Meet URL -> HTTP 400 INVALID_MEETING_URL & 0 updateMeetingStatus calls', r.status === 400 && r.body.error === 'INVALID_MEETING_URL' && statusUpdates.length === 0);
  }

  // 5. Provider initialization / token failure -> 503, 0 LIVE transitions
  {
    const { route, statusUpdates } = loadJoinRoute({
      sfuImpl: {
        generateParticipantToken: async () => {
          const e = new Error('LiveKit preview config error');
          e.code = 'LIVEKIT_PREVIEW_CONFIG_ERROR';
          e.statusCode = 503;
          throw e;
        },
      },
    });
    const r = await route.POST(req());
    assert('H05-PROVIDER-INIT-FAIL', 'LiveKit token init failure -> HTTP 503 & 0 updateMeetingStatus calls', r.status === 503 && r.body.error === 'LIVEKIT_PREVIEW_CONFIG_ERROR' && statusUpdates.length === 0);
  }

  // 6. Provider success followed by DB status update failure -> HTTP 409, no token returned
  {
    const { route, statusUpdates } = loadJoinRoute({
      updateRes: { success: false, code: 'UPDATE_FAILED', error: 'DB write failed' },
    });
    const r = await route.POST(req());
    assert('H06-DB-UPDATE-FAIL', 'Provider success + DB update failure -> HTTP 409 & no token returned', r.status === 409 && !r.body.token && statusUpdates.length === 1);
  }

  // 7. Successful provider & DB flow (LiveKit & Google Meet)
  {
    const lk = loadJoinRoute({});
    const rLk = await lk.route.POST(req());
    const gm = loadJoinRoute({ meeting: { ...baseMeeting, sfuProvider: 'google_meet', providerRoomUrl: 'https://meet.google.com/abc-defg-hij' } });
    const rGm = await gm.route.POST(req());
    assert(
      'H07-SUCCESS-BOTH-PROVIDERS',
      'Valid LiveKit & Google Meet flows transition SCHEDULED -> LIVE after validation and return expected payload',
      rLk.status === 200 && rLk.body.token === 'jwt_tok_123' && rLk.body.meeting.status === 'LIVE' && lk.statusUpdates.length === 1 &&
        rGm.status === 200 && rGm.body.redirectUrl === 'https://meet.google.com/abc-defg-hij' && gm.statusUpdates.length === 1
    );
  }

  // 8. Repeated LIVE join request -> idempotent (0 redundant status writes)
  {
    const { route, statusUpdates } = loadJoinRoute({ meeting: { ...baseMeeting, status: 'LIVE' } });
    const r = await route.POST(req());
    assert('H08-REPEATED-LIVE-IDEMPOTENT', 'Already-LIVE meeting join succeeds idempotently with 0 redundant status updates', r.status === 200 && r.body.success === true && statusUpdates.length === 0);
  }

  // 9. SCHEDULED meeting start transitions to LIVE
  {
    const { route, statusUpdates } = loadJoinRoute({ meeting: { ...baseMeeting, status: 'SCHEDULED' } });
    const r = await route.POST(req());
    assert('H09-SCHEDULED-START', 'Authorized host starting SCHEDULED meeting transitions to LIVE', r.status === 200 && statusUpdates.length === 1 && statusUpdates[0].status === 'LIVE');
  }

  // 10. COMPLETED meeting denial -> 400, 0 updates
  {
    const { route, statusUpdates } = loadJoinRoute({ meeting: { ...baseMeeting, status: 'COMPLETED' } });
    const r = await route.POST(req());
    assert('H10-COMPLETED-DENIED', 'COMPLETED meeting denied with HTTP 400 & 0 updates', r.status === 400 && r.body.error === 'MEETING_ENDED' && statusUpdates.length === 0);
  }

  // 11. CANCELLED meeting denial -> 400, 0 updates
  {
    const { route, statusUpdates } = loadJoinRoute({ meeting: { ...baseMeeting, status: 'CANCELLED' } });
    const r = await route.POST(req());
    assert('H11-CANCELLED-DENIED', 'CANCELLED meeting denied with HTTP 400 & 0 updates', r.status === 400 && r.body.error === 'MEETING_CANCELLED' && statusUpdates.length === 0);
  }

  // 12–15. Unauthorized, deactivated, suspended, terminated Facilitators denied -> 403, 0 updates
  for (const [id, reason, label] of [
    ['H12-UNAUTH-FAC', 'NOT_ASSIGNED', 'Unassigned Facilitator'],
    ['H13-DEACTIVATED-FAC', 'INACTIVE_PERSONNEL', 'Deactivated Facilitator'],
    ['H14-SUSPENDED-FAC', 'INACTIVE_PERSONNEL', 'Suspended Facilitator'],
    ['H15-TERMINATED-FAC', 'INACTIVE_PERSONNEL', 'Terminated Facilitator'],
  ]) {
    const { route, statusUpdates } = loadJoinRoute({
      facAuth: { authorized: false, reason, message: `${label} denied` },
    });
    const r = await route.POST(req());
    assert(id, `${label} denied with HTTP 403 & 0 updates`, r.status === 403 && statusUpdates.length === 0);
  }

  // 16 & 17. Authorized cohort-lead & training-session Facilitators
  for (const [id, src] of [
    ['H16-COHORT-LEAD-FAC', 'COHORT_LEAD'],
    ['H17-SESSION-ASSIGNED-FAC', 'TRAINING_SESSION'],
  ]) {
    const { route, statusUpdates } = loadJoinRoute({
      facAuth: { authorized: true, personnelId: 'per_fac_2', assignmentSource: src },
    });
    const r = await route.POST(req());
    assert(id, `Authorized ${src} Facilitator starts & joins SCHEDULED meeting`, r.status === 200 && r.body.isHost === true && statusUpdates.length === 1);
  }

  // 18. Cross-tenant meeting denial -> 404, 0 updates
  {
    const { route, statusUpdates } = loadJoinRoute({ meeting: { ...baseMeeting, tenantId: 'ten_OTHER' } });
    const r = await route.POST(req());
    assert('H18-CROSS-TENANT-DENIED', 'Cross-tenant meeting denied with HTTP 404 & 0 updates', r.status === 404 && statusUpdates.length === 0);
  }

  // 19. Finance Manager join/start preserved
  {
    const { route, statusUpdates } = loadJoinRoute({ role: 'Finance Manager' });
    const r = await route.POST(req());
    assert('H19-FINANCE-MANAGER-PRESERVED', 'Finance Manager start/join preserved (HTTP 200, isHost: true)', r.status === 200 && r.body.isHost === true && statusUpdates.length === 1);
  }

  // 20. Facilitator create & cancel remain denied (DEC-41-03)
  {
    const createMod = loadTsModule('app/api/meetings/create/route.ts', {
      '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u1' }, role: 'Facilitator', tenantId: 'ten_1' }) },
      '@/lib/supabase/server': { createServerClient: async () => ({}) },
      '@/lib/meetings/sfu': { getSFUService: () => ({}) },
      '@/lib/meetings/queries': { saveMeetingRecord: async () => ({ success: true, error: null }) },
    });
    const actionMod = loadTsModule('app/api/meetings/action/route.ts', {
      '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u1' }, role: 'Facilitator', tenantId: 'ten_1' }) },
      '@/lib/supabase/server': { createServerClient: async () => ({}) },
      '@/lib/meetings/queries': {
        getMeetingById: async () => ({ data: baseMeeting, error: null }),
        updateMeetingStatus: async () => ({ success: true, error: null }),
        checkMeetingDependencies: async () => ({}),
        deleteMeetingSafe: async () => ({ success: true }),
        verifyFacilitatorMeetingAccess: async () => ({ authorized: true, personnelId: 'per_fac_1', assignmentSource: 'DIRECT' }),
      },
    });
    const rCreate = await createMod.POST({ json: async () => ({ title: 'X', provider: 'livekit' }) });
    const rCancel = await actionMod.POST({ url: 'http://localhost/api/meetings/action', json: async () => ({ action: 'CANCEL_MEETING', meetingId: 'mtg_1' }) });
    assert('H20-FAC-CREATE-CANCEL-DENIED', 'Facilitator create (403) & cancel (403) remain strictly denied', rCreate.status === 403 && rCancel.status === 403);
  }

  console.log('\n========================================================================');
  console.log(` PHASE 2B.6.45 (AUTH-1M) RESULT: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log(' DISCLAIMER: Offline mocked persistence & mocked provider tests ONLY.');
  console.log(' Does NOT prove live LiveKit/Google Meet APIs or live DB concurrency.');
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
