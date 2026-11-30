'use strict';

/**
 * scripts/test_phase2b653_auth1u_meeting_lifecycle_and_url_remediation.js
 * Offline behavioral regression suite for CLASPTEK Phase 2B.6.53 (AUTH-1U):
 * - F-46-02 (DEC-50-01 Option A): Participant registration ordering, fail-closed 503,
 *   no token leak, no LIVE rollback, idempotent retry, and authoritative Student identity resolution.
 * - F-46-03 (DEC-50-02 through DEC-50-10): Canonical Google Meet URL validation across
 *   google-meet-url.ts, google-meet.ts, provider-readiness.ts, queries.ts, action/route.ts,
 *   join/route.ts, create/route.ts, invite/route.ts (zero email dispatch on invalid URL),
 *   and ShareMeetingModal.tsx.
 *
 * DISCLAIMER: Offline mocked persistence & mocked external provider tests ONLY.
 * Does NOT prove live PostgreSQL RLS/RPCs, live LiveKit/Google Meet/Resend APIs, or cross-instance concurrency.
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

function createStudentSupabaseMock({ students = [], enrolments = [] } = {}) {
  function makeBuilder(table) {
    const eqFilters = {};
    let excludedStatuses = [];
    const builder = {
      select: () => builder,
      eq: (col, val) => {
        eqFilters[col] = val;
        return builder;
      },
      not: (col, op, valStr) => {
        if (col === 'status' && op === 'in' && typeof valStr === 'string') {
          excludedStatuses = valStr
            .replace(/[()"]/g, '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }
        return builder;
      },
      maybeSingle: () => {
        const rows = table === 'students' ? students : table === 'enrolments' ? enrolments : [];
        const match = rows.find((row) => {
          for (const [k, v] of Object.entries(eqFilters)) {
            if (row[k] !== v) return false;
          }
          if (excludedStatuses.length > 0 && excludedStatuses.includes(row.status)) {
            return false;
          }
          return true;
        });
        return Promise.resolve({ data: match || null, error: null });
      },
    };
    return builder;
  }
  return { from: (table) => makeBuilder(table) };
}

async function run() {
  console.log('========================================================================');
  console.log(' CLASPTEK PHASE 2B.6.53 (AUTH-1U) — F-46-02 & F-46-03 REMEDIATION SUITE');
  console.log('========================================================================');

  // Phase 2B.6.64 (AUTH-25 / R-11): Historical Markdown & pre-merge SHA-256 bookkeeping removed for clean-branch CI independence.

  // ---------------------------------------------------------------------------
  // 2. F-46-03: CANONICAL GOOGLE MEET URL VALIDATION (DEC-50-02 TO DEC-50-10)
  // ---------------------------------------------------------------------------
  console.log('\n[2] F-46-03 — Canonical Google Meet URL Validation & Entry-Point Enforcement');

  const gmUrlMod = loadTsModule('lib/meetings/google-meet-url.ts', {});
  const gmMod = loadTsModule('lib/meetings/google-meet.ts', {});
  const prMod = loadTsModule('lib/meetings/provider-readiness.ts', {
    '@/lib/meetings/sfu': { getSFUService: () => ({}) },
  });
  const queriesMod = loadTsModule('lib/meetings/queries.ts', {
    '@/lib/auth/server': { getAuthoritativeSession: async () => null },
    '@/lib/supabase/server': { createServerClient: async () => ({}), createSupabaseServiceClient: () => ({}) },
  });

  const validUrls = [
    ['U01-CANONICAL-HTTPS', 'https://meet.google.com/abc-defg-hij'],
    ['U02-OPTIONAL-QUERY', 'https://meet.google.com/abc-defg-hij?authuser=0&hs=122'],
  ];

  for (const [id, url] of validUrls) {
    const rPr = await prMod.validateMeetingProviderReadiness({
      id: 'm1',
      publicId: 'p1',
      title: 'T',
      sfuProvider: 'google_meet',
      providerRoomUrl: url,
    });
    const mapped = queriesMod.mapDbRowToMeeting({
      id: 'm1',
      tenant_id: 't1',
      public_id: 'p1',
      title: 'T',
      provider: null,
      provider_room_url: url,
      scheduled_start: '2026-01-01',
      scheduled_end: '2026-01-01',
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
    });
    assert(
      id,
      `Valid URL '${url}' accepted uniformly across all validators & preserved verbatim`,
      gmUrlMod.isValidGoogleMeetUrl(url) === true &&
        gmMod.isValidGoogleMeetUrl(url) === true &&
        gmMod.normalizeGoogleMeetUrl(`  ${url}  `) === url &&
        rPr.ready === true &&
        rPr.redirectUrl === url &&
        mapped.sfuProvider === 'google_meet'
    );
  }

  const invalidUrls = [
    ['U03-HTTP-REJECTED', 'http://meet.google.com/abc-defg-hij'],
    ['U04-SUBDOMAIN-REJECTED', 'https://sub.meet.google.com/abc-defg-hij'],
    ['U05-ALT-HOST-REJECTED', 'https://meet.google.com.evil.com/abc-defg-hij'],
    ['U06-CREDENTIALS-REJECTED', 'https://user:pass@meet.google.com/abc-defg-hij'],
    ['U07-PORT-443-REJECTED', 'https://meet.google.com:443/abc-defg-hij'],
    ['U08-PORT-8080-444-REJECTED', 'https://meet.google.com:8080/abc-defg-hij'],
    ['U09-FRAGMENT-BARE-REJECTED', 'https://meet.google.com/abc-defg-hij#frag'],
    ['U10-FRAGMENT-AFTER-QUERY-REJECTED', 'https://meet.google.com/abc-defg-hij?authuser=0#frag'],
    ['U11-ENCODED-HOST-REJECTED', 'https://meet%2egoogle.com/abc-defg-hij'],
    ['U12-MALFORMED-CODE-REJECTED', 'https://meet.google.com/---'],
    ['U13-UPPERCASE-CODE-REJECTED', 'https://meet.google.com/ABC-DEFG-HIJ'],
    ['U14-TRAILING-DOT-HOMOGRAPH-REJECTED', 'https://meet.google.com./abc-defg-hij'],
  ];

  for (const [id, url] of invalidUrls) {
    const rPr = await prMod.validateMeetingProviderReadiness({
      id: 'm1',
      publicId: 'p1',
      title: 'T',
      sfuProvider: 'google_meet',
      providerRoomUrl: url,
    });
    const mapped = queriesMod.mapDbRowToMeeting({
      id: 'm1',
      tenant_id: 't1',
      public_id: 'p1',
      title: 'T',
      provider: null,
      provider_room_url: url,
      scheduled_start: '2026-01-01',
      scheduled_end: '2026-01-01',
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
    });
    let normThrew = false;
    try {
      gmMod.normalizeGoogleMeetUrl(url);
    } catch (e) {
      normThrew = e && e.code === 'INVALID_GOOGLE_MEET_URL';
    }
    assert(
      id,
      `Invalid URL '${url}' rejected uniformly across all validators`,
      gmUrlMod.isValidGoogleMeetUrl(url) === false &&
        gmMod.isValidGoogleMeetUrl(url) === false &&
        normThrew === true &&
        rPr.ready === false &&
        rPr.status === 400 &&
        rPr.error === 'INVALID_MEETING_URL' &&
        mapped.sfuProvider === 'unknown'
    );
  }

  // U15. Invalid stored URL rejected at action START_MEETING, join (no redirectUrl), and create (400 INVALID_GOOGLE_MEET_URL)
  {
    const badStored = 'https://user:pass@meet.google.com:443/ABC-DEFG-HIJ?authuser=0#frag';
    const baseMeetMtg = {
      id: 'mtg_gm_1',
      publicId: 'mtg-gm-1',
      tenantId: 'ten_1',
      title: 'GM Session',
      status: 'SCHEDULED',
      sfuProvider: 'google_meet',
      providerRoomUrl: badStored,
      deletedAt: null,
      settings: {},
    };
    const actionUpdates = [];
    const actionRoute = loadTsModule('app/api/meetings/action/route.ts', {
      '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' }) },
      '@/lib/supabase/server': { createServerClient: async () => ({}) },
      '@/lib/meetings/queries': {
        getMeetingById: async () => ({ data: baseMeetMtg, error: null }),
        updateMeetingStatus: async (id, st) => {
          actionUpdates.push({ id, st });
          return { success: true };
        },
        checkMeetingDependencies: async () => ({}),
        deleteMeetingSafe: async () => ({ success: true }),
        verifyFacilitatorMeetingAccess: async () => ({ authorized: true }),
      },
    });
    const rAct = await actionRoute.POST({
      url: 'http://localhost/api/meetings/action',
      json: async () => ({ action: 'START_MEETING', meetingId: 'mtg_gm_1' }),
    });

    const joinUpdates = [];
    const joinRoute = loadTsModule('app/api/meetings/join/route.ts', {
      '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' }) },
      '@/lib/supabase/server': { createServerClient: async () => ({}) },
      '@/lib/meetings/sfu': { getSFUService: () => ({}) },
      '@/lib/meetings/queries': {
        getMeetingById: async () => ({ data: baseMeetMtg, error: null }),
        updateMeetingStatus: async (id, st) => {
          joinUpdates.push({ id, st });
          return { success: true };
        },
        verifyFacilitatorMeetingAccess: async () => ({ authorized: true }),
      },
    });
    const rJoin = await joinRoute.POST({ json: async () => ({ meetingId: 'mtg_gm_1' }) });

    const createRoute = loadTsModule('app/api/meetings/create/route.ts', {
      '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' }) },
      '@/lib/supabase/server': { createServerClient: async () => ({}) },
      '@/lib/meetings/sfu': { getSFUService: () => ({}) },
      '@/lib/meetings/queries': { saveMeetingRecord: async () => ({ success: true }) },
    });
    const rCreate = await createRoute.POST({
      json: async () => ({
        title: 'Test GM',
        provider: 'google_meet',
        customGoogleMeetUrl: 'https://meet.google.com/abc-defg-hij?authuser=0#frag',
      }),
    });

    assert(
      'U15-START-JOIN-CREATE-FAIL-CLOSED',
      'Invalid stored URL fails closed at START (400 INVALID_MEETING_URL, 0 writes), JOIN (400, 0 writes, no redirectUrl), & CREATE (400 INVALID_GOOGLE_MEET_URL)',
      rAct.status === 400 &&
        rAct.body.error === 'INVALID_MEETING_URL' &&
        actionUpdates.length === 0 &&
        rJoin.status === 400 &&
        rJoin.body.error === 'INVALID_MEETING_URL' &&
        !rJoin.body.redirectUrl &&
        joinUpdates.length === 0 &&
        rCreate.status === 400 &&
        rCreate.body.error === 'INVALID_GOOGLE_MEET_URL'
    );
  }

  // U16. Invitation route rejects invalid stored URL BEFORE Resend dispatch or fallbackMailto (DEC-50-08)
  {
    const origFetch = global.fetch;
    const origResend = process.env.RESEND_API_KEY;
    let fetchCalls = 0;
    global.fetch = async () => {
      fetchCalls++;
      return { ok: true };
    };
    process.env.RESEND_API_KEY = 're_test_mock_key';
    try {
      const makeInviteRoute = (providerRoomUrl) =>
        loadTsModule('app/api/meetings/invite/route.ts', {
          '@/lib/auth/server': {
            requireAuth: async () => ({
              session: { user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' },
            }),
          },
          '@/lib/ess/queries': { getAuthoritativePersonnel: async () => null },
          '@/lib/meetings/queries': {
            getMeetingById: async () => ({
              data: {
                id: 'mtg_inv_1',
                publicId: 'mtg-inv-1',
                tenantId: 'ten_1',
                title: 'Invite Test',
                sfuProvider: 'google_meet',
                providerRoomUrl,
              },
              error: null,
            }),
          },
        });

      const rInvalid = await makeInviteRoute('https://meet%2egoogle.com/abc-defg-hij').POST({
        json: async () => ({ meetingId: 'mtg_inv_1', recipients: ['a@clasptek.org'] }),
      });
      const rMissing = await makeInviteRoute('').POST({
        json: async () => ({ meetingId: 'mtg_inv_1', recipients: ['a@clasptek.org'] }),
      });
      const callsAfterInvalid = fetchCalls;
      const rValid = await makeInviteRoute('https://meet.google.com/abc-defg-hij?authuser=0').POST({
        json: async () => ({ meetingId: 'mtg_inv_1', recipients: ['a@clasptek.org'] }),
      });

      assert(
        'U16-INVITE-ZERO-EMAILS-ON-INVALID',
        'Invite route rejects invalid/missing Google Meet URLs (400) with 0 Resend calls & no fallbackMailto; allows valid canonical URL',
        rInvalid.status === 400 &&
          rInvalid.body.error === 'INVALID_MEETING_URL' &&
          !rInvalid.body.fallbackMailto &&
          rMissing.status === 400 &&
          rMissing.body.error === 'NO_MEETING_URL' &&
          callsAfterInvalid === 0 &&
          rValid.status === 200 &&
          rValid.body.success === true &&
          fetchCalls === 1
      );
    } finally {
      global.fetch = origFetch;
      if (origResend === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = origResend;
    }
  }

  // U17. Client ShareMeetingModal uses isomorphic shared helper (no Node-only imports)
  {
    const modalSrc = fs.readFileSync(path.join(ROOT, 'components/meetings/ShareMeetingModal.tsx'), 'utf8');
    const urlHelperSrc = fs.readFileSync(path.join(ROOT, 'lib/meetings/google-meet-url.ts'), 'utf8');
    assert(
      'U17-CLIENT-SHARED-HELPER',
      'ShareMeetingModal uses isomorphic lib/meetings/google-meet-url.ts (zero Node-only imports) & preserves isValidGoogleMeetShareUrl',
      modalSrc.includes("from '@/lib/meetings/google-meet-url'") &&
        modalSrc.includes('isValidGoogleMeetShareUrl') &&
        !urlHelperSrc.includes("from 'crypto'") &&
        !urlHelperSrc.includes("require(")
    );
  }

  // ---------------------------------------------------------------------------
  // 3. F-46-02: PARTICIPANT REGISTRATION ORDERING, FAIL-CLOSED & STUDENT ID
  // ---------------------------------------------------------------------------
  console.log('\n[3] F-46-02 — Registration Ordering, Fail-Closed 503 & Authoritative Student Identity');

  const baseLiveKitMeeting = {
    id: 'mtg_lk_1',
    publicId: 'mtg-lk-1',
    tenantId: 'ten_1',
    cohortId: 'coh_1',
    trainingSessionId: 'ts_1',
    facilitatorId: 'per_fac_1',
    title: 'LiveKit Class',
    status: 'SCHEDULED',
    participantAccess: 'COHORT_ONLY',
    sfuProvider: 'livekit',
    providerRoomUrl: null,
    recordingStatus: 'NOT_STARTED',
    recordingMetadata: {},
    deletedAt: null,
  };

  function loadJoinHarness({
    role = 'Super Admin',
    userId = 'u_admin',
    tenantId = 'ten_1',
    meeting = baseLiveKitMeeting,
    supabaseMock = createStudentSupabaseMock(),
    sfuImpl = null,
    updateRes = { success: true, alreadyLive: false, error: null },
    registerImpl = null,
  } = {}) {
    const events = [];
    const statusUpdates = [];
    const registerCalls = [];
    const tokenCalls = [];
    let currentStatus = meeting.status;

    const route = loadTsModule('app/api/meetings/join/route.ts', {
      '@/lib/auth/server': {
        getAuthoritativeSession: async () => ({
          user: { id: userId, email: 'u@clasptek.org', user_metadata: { full_name: 'User One' } },
          role,
          tenantId,
        }),
      },
      '@/lib/supabase/server': {
        createServerClient: async () => supabaseMock,
      },
      '@/lib/meetings/sfu': {
        getSFUService: () =>
          sfuImpl || {
            generateParticipantToken: async (params) => {
              events.push(`token:canPublish=${params.canPublish}`);
              tokenCalls.push(params);
              return { token: `jwt_secret_tok_${tokenCalls.length}`, serverUrl: 'wss://lk.clasptek.local' };
            },
          },
      },
      '@/lib/meetings/recording-service': {
        registerMeetingParticipant: async (params) => {
          events.push('registerMeetingParticipant');
          registerCalls.push(params);
          if (registerImpl) return registerImpl(params);
          return { canPublish: true, requiresConsent: false };
        },
      },
      '@/lib/meetings/queries': {
        getMeetingById: async () => ({ data: { ...meeting, status: currentStatus }, error: null }),
        verifyFacilitatorMeetingAccess: async () => ({ authorized: true, personnelId: 'per_fac_1', assignmentSource: 'DIRECT' }),
        updateMeetingStatus: async (id, st) => {
          events.push(`updateMeetingStatus:${st}`);
          statusUpdates.push({ id, status: st });
          if (updateRes.success) currentStatus = st;
          return updateRes;
        },
      },
    });
    return { route, events, statusUpdates, registerCalls, tokenCalls, getStatus: () => currentStatus };
  }

  // R01. Exact ordering: token -> updateMeetingStatus('LIVE') -> registerMeetingParticipant -> 200
  {
    const h = loadJoinHarness();
    const r = await h.route.POST({ json: async () => ({ meetingId: 'mtg_lk_1' }) });
    const iTok = h.events.findIndex((e) => e.startsWith('token:'));
    const iUpd = h.events.indexOf('updateMeetingStatus:LIVE');
    const iReg = h.events.indexOf('registerMeetingParticipant');
    assert(
      'R01-EXACT-ORDERING-SUCCESS',
      'Successful join runs token -> updateMeetingStatus(LIVE) -> registerMeetingParticipant -> 200',
      r.status === 200 && r.body.token === 'jwt_secret_tok_1' && iTok >= 0 && iUpd > iTok && iReg > iUpd
    );
  }

  // R02. LiveKit token failure -> 503, 0 status updates, 0 registerMeetingParticipant calls
  {
    const h = loadJoinHarness({
      sfuImpl: {
        generateParticipantToken: async () => {
          const e = new Error('LiveKit unavailable');
          e.statusCode = 503;
          e.code = 'PROVIDER_INIT_FAILED';
          throw e;
        },
      },
    });
    const r = await h.route.POST({ json: async () => ({ meetingId: 'mtg_lk_1' }) });
    assert(
      'R02-TOKEN-FAIL-ZERO-REG',
      'LiveKit token failure -> HTTP 503, 0 status updates, 0 participant registration writes',
      r.status === 503 && h.statusUpdates.length === 0 && h.registerCalls.length === 0 && h.getStatus() === 'SCHEDULED'
    );
  }

  // R03. updateMeetingStatus('LIVE') failure -> 409, no token, 0 registerMeetingParticipant calls
  {
    const h = loadJoinHarness({
      updateRes: { success: false, code: 'UPDATE_FAILED', error: 'DB error' },
    });
    const r = await h.route.POST({ json: async () => ({ meetingId: 'mtg_lk_1' }) });
    assert(
      'R03-ACTIVATION-FAIL-ZERO-REG',
      'DB activation failure -> HTTP 409, no token, 0 participant registration writes',
      r.status === 409 && !r.body.token && h.statusUpdates.length === 1 && h.registerCalls.length === 0 && h.getStatus() === 'SCHEDULED'
    );
  }

  // R04 & R05. Real registerMeetingParticipant() fails closed on { success: false } AND missing/malformed persistence result
  {
    const loadRealRecSvc = (persistReturn) =>
      loadTsModule('lib/meetings/recording-service.ts', {
        '@/lib/supabase/server': { createServerClient: async () => createStudentSupabaseMock(), createSupabaseServiceClient: () => ({}) },
        '@/lib/meetings/queries': {
          getMeetingById: async () => ({ data: { ...baseLiveKitMeeting, status: 'LIVE' }, error: null }),
          updateMeetingRecordingMetadata: async () => persistReturn,
        },
      });

    let errFalse = null;
    try {
      await loadRealRecSvc({ success: false, error: 'secret_pg_internal_detail' }).registerMeetingParticipant({
        meetingId: 'mtg_lk_1',
        participantId: 'u_admin',
        participantName: 'Admin',
        role: 'HOST',
        session: { user: { id: 'u_admin' }, role: 'Super Admin', tenantId: 'ten_1' },
      });
    } catch (e) {
      errFalse = e;
    }

    let errMalformed = null;
    try {
      await loadRealRecSvc(null).registerMeetingParticipant({
        meetingId: 'mtg_lk_1',
        participantId: 'u_admin',
        participantName: 'Admin',
        role: 'HOST',
        session: { user: { id: 'u_admin' }, role: 'Super Admin', tenantId: 'ten_1' },
      });
    } catch (e) {
      errMalformed = e;
    }

    assert(
      'R04-REAL-REG-FAILS-ON-PERSIST-FALSE',
      'Real registerMeetingParticipant throws 503 PARTICIPANT_REGISTRATION_FAILED on { success: false } without leaking internal error',
      Boolean(errFalse) && errFalse.statusCode === 503 && errFalse.code === 'PARTICIPANT_REGISTRATION_FAILED' && !String(errFalse.message).includes('secret_pg_internal_detail')
    );
    assert(
      'R05-REAL-REG-FAILS-ON-MALFORMED-RESULT',
      'Real registerMeetingParticipant throws 503 PARTICIPANT_REGISTRATION_FAILED on null/malformed persistence result',
      Boolean(errMalformed) && errMalformed.statusCode === 503 && errMalformed.code === 'PARTICIPANT_REGISTRATION_FAILED'
    );
  }

  // R06, R07, R08. Post-activation registration failure -> 503 PARTICIPANT_REGISTRATION_FAILED, no token, no serverUrl, NO LIVE rollback, idempotent retry succeeds!
  {
    let failFirst = true;
    const h = loadJoinHarness({
      registerImpl: async () => {
        if (failFirst) {
          failFirst = false;
          throw new Error('internal_db_secret_dsn_xyz');
        }
        return { canPublish: true, requiresConsent: false };
      },
    });
    const rFail = await h.route.POST({ json: async () => ({ meetingId: 'mtg_lk_1' }) });
    const serialized = JSON.stringify(rFail.body);
    const statusAfterFail = h.getStatus();

    // Retry on same harness (meeting is now LIVE)
    const rRetry = await h.route.POST({ json: async () => ({ meetingId: 'mtg_lk_1' }) });

    assert(
      'R06-POST-ACTIVATION-REG-FAIL-CLOSED-NO-ROLLBACK',
      'Post-activation registration failure -> 503 PARTICIPANT_REGISTRATION_FAILED, no token/serverUrl/secret leak, meeting stays LIVE (no rollback)',
      rFail.status === 503 &&
        rFail.body.error === 'PARTICIPANT_REGISTRATION_FAILED' &&
        !rFail.body.token &&
        !rFail.body.serverUrl &&
        !serialized.includes('internal_db_secret') &&
        !serialized.includes('jwt_secret_tok') &&
        statusAfterFail === 'LIVE' &&
        h.statusUpdates.length === 1 &&
        h.statusUpdates[0].status === 'LIVE'
    );
    assert(
      'R08-IDEMPOTENT-RETRY-SUCCEEDS',
      'Authorized retry after 503 on LIVE meeting performs 0 redundant status updates and succeeds with HTTP 200 + token',
      rRetry.status === 200 && rRetry.body.success === true && Boolean(rRetry.body.token) && h.statusUpdates.length === 1
    );

    // R07. Malformed registration return value fails closed
    const hBadRet = loadJoinHarness({ registerImpl: async () => null });
    const rBadRet = await hBadRet.route.POST({ json: async () => ({ meetingId: 'mtg_lk_1' }) });
    assert(
      'R07-MALFORMED-REG-RETURN-FAIL-CLOSED',
      'Malformed null return from registerMeetingParticipant -> 503 PARTICIPANT_REGISTRATION_FAILED & no token',
      rBadRet.status === 503 && rBadRet.body.error === 'PARTICIPANT_REGISTRATION_FAILED' && !rBadRet.body.token
    );
  }

  // R09. Active consent session enforces canPublish: false & re-signs token if recording starts mid-join
  {
    const h = loadJoinHarness({
      meeting: {
        ...baseLiveKitMeeting,
        status: 'LIVE',
        recordingStatus: 'NOT_STARTED',
        recordingMetadata: { consent_session: { sessionId: 'cs_1', status: 'PENDING_CONSENT', consents: {} } },
      },
      registerImpl: async () => ({ canPublish: false, requiresConsent: true }),
    });
    const r = await h.route.POST({ json: async () => ({ meetingId: 'mtg_lk_1' }) });
    assert(
      'R09-CONSENT-RESTRICTED-TOKEN',
      'Active consent session restricts token canPublish=false & requiresConsent=true via read-only pre-evaluation',
      r.status === 200 && r.body.canPublish === false && r.body.requiresConsent === true && h.tokenCalls[0].canPublish === false
    );
  }

  // R10, R11, R12. Authoritative Student identity resolution (real registerMeetingParticipant):
  // auth.users.id -> public.students.user_id -> public.students.id -> public.enrolments.student_id
  {
    const studentSb = createStudentSupabaseMock({
      students: [
        { id: 'stu_real_1', user_id: 'auth_uuid_student_1', tenant_id: 'ten_1' },
        { id: 'stu_withdrawn_2', user_id: 'auth_uuid_withdrawn_2', tenant_id: 'ten_1' },
      ],
      enrolments: [
        { id: 'enr_1', cohort_id: 'coh_1', student_id: 'stu_real_1', tenant_id: 'ten_1', status: 'ACTIVE' },
        { id: 'enr_2', cohort_id: 'coh_1', student_id: 'stu_withdrawn_2', tenant_id: 'ten_1', status: 'WITHDRAWN' },
      ],
    });
    const recSvc = loadTsModule('lib/meetings/recording-service.ts', {
      '@/lib/supabase/server': { createServerClient: async () => studentSb, createSupabaseServiceClient: () => ({}) },
      '@/lib/meetings/queries': {
        getMeetingById: async () => ({ data: { ...baseLiveKitMeeting, status: 'LIVE' }, error: null }),
        updateMeetingRecordingMetadata: async () => ({ success: true, error: null }),
      },
    });

    // R10: Correct authenticated Student resolved via students.user_id -> students.id -> enrolments.student_id
    const okRes = await recSvc.registerMeetingParticipant({
      meetingId: 'mtg_lk_1',
      participantId: 'auth_uuid_student_1',
      participantName: 'Real Student',
      role: 'STUDENT',
      session: { user: { id: 'auth_uuid_student_1' }, role: 'Student', tenantId: 'ten_1' },
    });
    assert(
      'R10-STUDENT-IDENTITY-RESOLVED',
      'Authenticated Student resolves auth.users.id -> students.id -> enrolments.student_id and succeeds',
      okRes && okRes.canPublish === true && okRes.requiresConsent === false
    );

    // R11: Attacker trying to substitute enrolled student's ID via participantId is DENIED (403)
    let spoofErr = null;
    try {
      await recSvc.registerMeetingParticipant({
        meetingId: 'mtg_lk_1',
        participantId: 'stu_real_1',
        participantName: 'Spoofer',
        role: 'STUDENT',
        session: { user: { id: 'auth_uuid_attacker' }, role: 'Student', tenantId: 'ten_1' },
      });
    } catch (e) {
      spoofErr = e;
    }
    assert(
      'R11-STUDENT-SUBSTITUTION-DENIED',
      'Another user supplying enrolled student ID as participantId is denied (403 FORBIDDEN)',
      Boolean(spoofErr) && spoofErr.statusCode === 403 && spoofErr.code === 'FORBIDDEN'
    );

    // R12: Withdrawn student denied (403); full join route for enrolled Student works end-to-end
    let withdrawnErr = null;
    try {
      await recSvc.registerMeetingParticipant({
        meetingId: 'mtg_lk_1',
        participantId: 'auth_uuid_withdrawn_2',
        participantName: 'Withdrawn Student',
        role: 'STUDENT',
        session: { user: { id: 'auth_uuid_withdrawn_2' }, role: 'Student', tenantId: 'ten_1' },
      });
    } catch (e) {
      withdrawnErr = e;
    }
    const studentJoin = loadJoinHarness({
      role: 'Student',
      userId: 'auth_uuid_student_1',
      meeting: { ...baseLiveKitMeeting, status: 'LIVE' },
      supabaseMock: studentSb,
      registerImpl: (p) => recSvc.registerMeetingParticipant(p),
    });
    const rStuJoin = await studentJoin.route.POST({ json: async () => ({ meetingId: 'mtg_lk_1' }) });
    assert(
      'R12-WITHDRAWN-DENIED-AND-ENROLLED-STUDENT-JOIN-OK',
      'Withdrawn Student denied (403); enrolled Student joins LIVE LiveKit meeting cleanly (200, isHost: false)',
      Boolean(withdrawnErr) && withdrawnErr.statusCode === 403 && rStuJoin.status === 200 && rStuJoin.body.isHost === false && Boolean(rStuJoin.body.token)
    );
  }

  console.log('\n========================================================================');
  console.log(` PHASE 2B.6.53 (AUTH-1U) RESULT: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log(' DISCLAIMER: Offline mocked persistence & mocked provider tests ONLY.');
  console.log(' Does NOT prove live PostgreSQL RLS/RPCs, live provider APIs, or cross-instance concurrency.');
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
