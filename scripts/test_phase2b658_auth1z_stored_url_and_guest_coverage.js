'use strict';

/**
 * scripts/test_phase2b658_auth1z_stored_url_and_guest_coverage.js
 * Offline behavioral regression suite for CLASPTEK Phase 2B.6.58 (AUTH-1Z):
 * - PA-57-01 (DEC-50-09 & DEC-50-10): Strict exact-value validation of stored Google Meet URLs
 *   (all 12 leading/trailing whitespace vectors rejected across validator, provider-readiness,
 *   queries, action START, join, and invite routes; zero silent rewriting; new user submission
 *   trimming preserved in normalizeGoogleMeetUrl / create route).
 * - PA-57-02: Restores missing offline behavioral coverage for:
 *   1. Real updateMeetingRecordingMetadata(..., { participantRegistration: true }) guardrails &
 *      fail-closed propagation through real registerMeetingParticipant() & join/route.ts.
 *   2. Real createGuestRequest() happy path + persistence failure + lookupGuestRequestByToken().
 *   3. Real listGuestRequestsForMeeting() tenant/meeting scoping, empty handling, secret scrubbing & DB error propagation.
 *   4. Real decideGuestRequest() -> real LiveKitService.generateParticipantToken({ role: 'GUEST' })
 *      decoded & signature-verified JWT claims (roomAdmin: false, roomCreate: false, 7200s TTL, escalation block).
 *
 * DISCLAIMER: Offline mocked persistence & in-process HS256 JWT signing ONLY.
 * Does NOT prove live PostgreSQL RLS/RPCs, live LiveKit server verification, live Google/Resend APIs,
 * or cross-instance concurrency.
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

function decodeAndVerifyHs256Jwt(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { validSig: false, payload: null };
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${parts[0]}.${parts[1]}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return {
    validSig: parts[2] === expectedSig,
    header: JSON.parse(Buffer.from(parts[0], 'base64').toString('utf8')),
    payload: JSON.parse(Buffer.from(padded, 'base64').toString('utf8')),
  };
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
  console.log(' CLASPTEK PHASE 2B.6.58 (AUTH-1Z) — STORED URL & GUEST COVERAGE SUITE');
  console.log('========================================================================');

  // Phase 2B.6.64 (AUTH-25 / R-11): Historical Markdown & pre-merge SHA-256 bookkeeping removed for clean-branch CI independence.

  // ---------------------------------------------------------------------------
  // 2. PA-57-01 — STRICT STORED GOOGLE MEET URL VALIDATION (ALL 12 WHITESPACE CASES)
  // ---------------------------------------------------------------------------
  console.log('\n[2] PA-57-01 — Strict Exact-Value Stored Google Meet URL Validation');

  const gmUrlMod = loadTsModule('lib/meetings/google-meet-url.ts', {});
  const gmMod = loadTsModule('lib/meetings/google-meet.ts', {});
  const prMod = loadTsModule('lib/meetings/provider-readiness.ts', {
    '@/lib/meetings/sfu': { getSFUService: () => ({}) },
  });
  const queriesMod = loadTsModule('lib/meetings/queries.ts', {
    '@/lib/auth/server': { getAuthoritativeSession: async () => null },
    '@/lib/supabase/server': { createServerClient: async () => ({}), createSupabaseServiceClient: () => ({}) },
  });

  const baseUrl = 'https://meet.google.com/abc-defg-hij';
  const storedWhitespaceCases = [
    ['W01-LEADING-SPACE', ` ${baseUrl}`, 'Stored URL with leading ordinary space rejected'],
    ['W02-TRAILING-SPACE', `${baseUrl} `, 'Stored URL with trailing ordinary space rejected'],
    ['W03-LEADING-TAB', `\t${baseUrl}`, 'Stored URL with leading tab rejected'],
    ['W04-TRAILING-TAB', `${baseUrl}\t`, 'Stored URL with trailing tab rejected'],
    ['W05-LEADING-CRLF', `\r\n${baseUrl}`, 'Stored URL with leading CR/LF rejected'],
    ['W06-TRAILING-CRLF', `${baseUrl}\r\n`, 'Stored URL with trailing CR/LF rejected'],
    ['W07-LEADING-NBSP', `\u00A0${baseUrl}`, 'Stored URL with leading NBSP (U+00A0) rejected'],
    ['W08-TRAILING-NBSP', `${baseUrl}\u00A0`, 'Stored URL with trailing NBSP (U+00A0) rejected'],
    ['W09-LEADING-U2003', `\u2003${baseUrl}`, 'Stored URL with leading EM SPACE (U+2003) rejected'],
    ['W10-TRAILING-U2003', `${baseUrl}\u2003`, 'Stored URL with trailing EM SPACE (U+2003) rejected'],
    ['W11-LEADING-UFEFF', `\uFEFF${baseUrl}`, 'Stored URL with leading BOM (U+FEFF) rejected'],
    ['W12-TRAILING-UFEFF', `${baseUrl}\uFEFF`, 'Stored URL with trailing BOM (U+FEFF) rejected'],
  ];

  const origFetch = global.fetch;
  const origResend = process.env.RESEND_API_KEY;
  let resendFetchCalls = 0;
  global.fetch = async () => {
    resendFetchCalls++;
    return { ok: true };
  };
  process.env.RESEND_API_KEY = 're_test_mock_key_58';

  try {
    for (const [id, storedUrl, desc] of storedWhitespaceCases) {
      const mtg = {
        id: 'mtg_w_1',
        publicId: 'mtg-w-1',
        tenantId: 'ten_1',
        title: 'Stored Whitespace Test',
        status: 'SCHEDULED',
        sfuProvider: 'google_meet',
        providerRoomUrl: storedUrl,
        deletedAt: null,
        settings: {},
      };

      const vFn = gmUrlMod.isValidGoogleMeetUrl(storedUrl);
      const rPr = await prMod.validateMeetingProviderReadiness(mtg);
      const mapped = queriesMod.mapDbRowToMeeting({
        id: 'mtg_w_1',
        tenant_id: 'ten_1',
        public_id: 'mtg-w-1',
        title: 'Stored Whitespace Test',
        provider: null,
        provider_room_url: storedUrl,
        scheduled_start: '2026-01-01',
        scheduled_end: '2026-01-01',
        created_at: '2026-01-01',
        updated_at: '2026-01-01',
      });

      let actUpdates = 0;
      const actionRoute = loadTsModule('app/api/meetings/action/route.ts', {
        '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' }) },
        '@/lib/supabase/server': { createServerClient: async () => ({}) },
        '@/lib/meetings/queries': {
          getMeetingById: async () => ({ data: mtg, error: null }),
          updateMeetingStatus: async () => { actUpdates++; return { success: true }; },
          checkMeetingDependencies: async () => ({}),
          deleteMeetingSafe: async () => ({ success: true }),
          verifyFacilitatorMeetingAccess: async () => ({ authorized: true }),
        },
      });
      const rAct = await actionRoute.POST({
        url: 'http://localhost/api/meetings/action',
        json: async () => ({ action: 'START_MEETING', meetingId: 'mtg_w_1' }),
      });

      let joinUpdates = 0;
      const joinRoute = loadTsModule('app/api/meetings/join/route.ts', {
        '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' }) },
        '@/lib/supabase/server': { createServerClient: async () => ({}) },
        '@/lib/meetings/sfu': { getSFUService: () => ({}) },
        '@/lib/meetings/queries': {
          getMeetingById: async () => ({ data: mtg, error: null }),
          updateMeetingStatus: async () => { joinUpdates++; return { success: true }; },
          verifyFacilitatorMeetingAccess: async () => ({ authorized: true }),
        },
      });
      const rJoin = await joinRoute.POST({ json: async () => ({ meetingId: 'mtg_w_1' }) });

      const callsBeforeInvite = resendFetchCalls;
      const inviteRoute = loadTsModule('app/api/meetings/invite/route.ts', {
        '@/lib/auth/server': { requireAuth: async () => ({ session: { user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' } }) },
        '@/lib/ess/queries': { getAuthoritativePersonnel: async () => null },
        '@/lib/meetings/queries': { getMeetingById: async () => ({ data: mtg, error: null }) },
      });
      const rInvite = await inviteRoute.POST({
        json: async () => ({ meetingId: 'mtg_w_1', recipients: ['stu@clasptek.org'] }),
      });

      assert(
        id,
        `${desc} across validator, provider-readiness, queries (no rewrite), START, JOIN (no redirect/LIVE/token), and INVITE (0 emails)`,
        vFn === false &&
          rPr.ready === false &&
          rPr.status === 400 &&
          rPr.error === 'INVALID_MEETING_URL' &&
          mapped.sfuProvider === 'unknown' &&
          mapped.providerRoomUrl === storedUrl &&
          rAct.status === 400 &&
          rAct.body.error === 'INVALID_MEETING_URL' &&
          actUpdates === 0 &&
          rJoin.status === 400 &&
          rJoin.body.error === 'INVALID_MEETING_URL' &&
          !rJoin.body.redirectUrl &&
          !rJoin.body.token &&
          joinUpdates === 0 &&
          rInvite.status === 400 &&
          rInvite.body.error === 'INVALID_MEETING_URL' &&
          !rInvite.body.fallbackMailto &&
          resendFetchCalls === callsBeforeInvite &&
          mtg.providerRoomUrl === storedUrl &&
          mtg.status === 'SCHEDULED'
      );
    }

    // W13. Valid stored URL with zero surrounding whitespace succeeds across all paths without rewriting
    {
      const validStored = 'https://meet.google.com/abc-defg-hij?authuser=0';
      const mtg = {
        id: 'mtg_w_ok',
        publicId: 'mtg-w-ok',
        tenantId: 'ten_1',
        title: 'Valid Stored GM',
        status: 'SCHEDULED',
        sfuProvider: 'google_meet',
        providerRoomUrl: validStored,
        deletedAt: null,
        settings: {},
      };
      const rPr = await prMod.validateMeetingProviderReadiness(mtg);
      let joinUpdates = 0;
      const joinRoute = loadTsModule('app/api/meetings/join/route.ts', {
        '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' }) },
        '@/lib/supabase/server': { createServerClient: async () => ({}) },
        '@/lib/meetings/sfu': { getSFUService: () => ({}) },
        '@/lib/meetings/queries': {
          getMeetingById: async () => ({ data: mtg, error: null }),
          updateMeetingStatus: async () => { joinUpdates++; return { success: true }; },
          verifyFacilitatorMeetingAccess: async () => ({ authorized: true }),
        },
      });
      const rJoin = await joinRoute.POST({ json: async () => ({ meetingId: 'mtg_w_ok' }) });
      const callsBefore = resendFetchCalls;
      const inviteRoute = loadTsModule('app/api/meetings/invite/route.ts', {
        '@/lib/auth/server': { requireAuth: async () => ({ session: { user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' } }) },
        '@/lib/ess/queries': { getAuthoritativePersonnel: async () => null },
        '@/lib/meetings/queries': { getMeetingById: async () => ({ data: mtg, error: null }) },
      });
      const rInvite = await inviteRoute.POST({
        json: async () => ({ meetingId: 'mtg_w_ok', recipients: ['stu@clasptek.org'] }),
      });

      assert(
        'W13-VALID-EXACT-STORED-URL',
        'Valid stored URL with no surrounding whitespace succeeds cleanly (exact redirectUrl, LIVE transition, invite sent)',
        gmUrlMod.isValidGoogleMeetUrl(validStored) === true &&
          rPr.ready === true &&
          rPr.redirectUrl === validStored &&
          rJoin.status === 200 &&
          rJoin.body.redirectUrl === validStored &&
          joinUpdates === 1 &&
          rInvite.status === 200 &&
          resendFetchCalls === callsBefore + 1
      );
    }

    // W14. New user submission trimming preserved via normalizeGoogleMeetUrl & POST /api/meetings/create
    {
      let savedRecord = null;
      const createRoute = loadTsModule('app/api/meetings/create/route.ts', {
        '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' }) },
        '@/lib/supabase/server': { createServerClient: async () => ({}) },
        '@/lib/meetings/sfu': { getSFUService: () => ({}) },
        '@/lib/meetings/queries': {
          saveMeetingRecord: async (rec) => {
            savedRecord = rec;
            return { success: true };
          },
        },
      });
      const rCreate = await createRoute.POST({
        json: async () => ({
          title: 'New User Submission Trim Test',
          provider: 'google_meet',
          customGoogleMeetUrl: '  https://meet.google.com/abc-defg-hij?authuser=1  ',
        }),
      });
      assert(
        'W14-NEW-USER-INPUT-TRIM-PRESERVED',
        'New user input trimming remains intact in normalizeGoogleMeetUrl & create/route.ts (persists clean canonical URL)',
        gmMod.normalizeGoogleMeetUrl('  https://meet.google.com/abc-defg-hij  ') === 'https://meet.google.com/abc-defg-hij' &&
          rCreate.status === 201 &&
          rCreate.body.meetUrl === 'https://meet.google.com/abc-defg-hij?authuser=1' &&
          savedRecord &&
          savedRecord.providerRoomUrl === 'https://meet.google.com/abc-defg-hij?authuser=1'
      );
    }
  } finally {
    global.fetch = origFetch;
    if (origResend === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = origResend;
  }

  // ---------------------------------------------------------------------------
  // 3. PA-57-02A — PARTICIPANT-REGISTRATION METADATA GUARDRAILS (REAL queries.ts + recording-service.ts + join/route.ts)
  // ---------------------------------------------------------------------------
  console.log('\n[3] PA-57-02A — Participant-Registration Metadata Guardrail Coverage');

  function buildRealMetadataGuardrailHarness({
    meetingRow,
    students = [],
    enrolments = [],
    rpcResult = { data: { success: true }, error: null },
    rpcThrows = false,
  }) {
    const rpcCalls = [];
    const studentSb = createStudentSupabaseMock({ students, enrolments });

    const serviceClientMock = {
      rpc: async (fnName, params) => {
        rpcCalls.push({ fnName, params });
        if (rpcThrows) throw new Error('RPC_TIMEOUT_INTERNAL_SECRET_DSN');
        return rpcResult;
      },
      from: (table) => {
        if (table === 'meetings') {
          const chain = {
            select: () => chain,
            eq: () => chain,
            or: () => chain,
            is: () => chain,
            maybeSingle: async () => ({ data: meetingRow, error: null }),
          };
          return chain;
        }
        return studentSb.from(table);
      },
    };

    // Load REAL lib/meetings/queries.ts with mocked Supabase boundary ONLY
    const realQueries = loadTsModule('lib/meetings/queries.ts', {
      '@/lib/auth/server': {
        getAuthoritativeSession: async () => ({
          user: { id: 'auth_stu_1', email: 'stu@clasptek.org', user_metadata: { full_name: 'Student One' } },
          role: 'Student',
          tenantId: 'ten_1',
        }),
      },
      '@/lib/supabase/server': {
        createServerClient: async () => ({
          from: (table) => {
            if (table === 'meetings') {
              const chain = {
                select: () => chain,
                eq: () => chain,
                or: () => chain,
                is: () => chain,
                maybeSingle: async () => ({ data: meetingRow, error: null }),
              };
              return chain;
            }
            return studentSb.from(table);
          },
        }),
        createSupabaseServiceClient: () => serviceClientMock,
      },
    });

    // Load REAL lib/meetings/recording-service.ts wired to REAL queries.ts
    const realRecSvc = loadTsModule('lib/meetings/recording-service.ts', {
      '@/lib/supabase/server': {
        createServerClient: async () => studentSb,
        createSupabaseServiceClient: () => serviceClientMock,
      },
      '@/lib/meetings/queries': realQueries,
    });

    return { realQueries, realRecSvc, studentSb, rpcCalls };
  }

  const dbMeetingRowLive = {
    id: 'mtg_guard_1',
    tenant_id: 'ten_1',
    public_id: 'mtg-guard-1',
    title: 'Guardrail Session',
    cohort_id: 'coh_1',
    facilitator_id: 'pers_fac_1',
    status: 'LIVE',
    participant_access: 'COHORT_ONLY',
    provider: 'livekit',
    provider_room_url: null,
    recording_status: 'RECORDING',
    recording_metadata: { active_participants: [] },
    scheduled_start: '2026-01-01T10:00:00Z',
    scheduled_end: '2026-01-01T12:00:00Z',
    created_at: '2026-01-01T09:00:00Z',
    updated_at: '2026-01-01T09:00:00Z',
    deleted_at: null,
  };

  // G01. Real updateMeetingRecordingMetadata(..., { participantRegistration: true }) accepts valid participant update
  {
    const h = buildRealMetadataGuardrailHarness({
      meetingRow: dbMeetingRowLive,
      students: [{ id: 'stu_real_1', user_id: 'auth_stu_1', tenant_id: 'ten_1' }],
      enrolments: [{ id: 'enr_1', cohort_id: 'coh_1', student_id: 'stu_real_1', tenant_id: 'ten_1', status: 'ACTIVE' }],
      rpcResult: { data: { success: true }, error: null },
    });

    const regRes = await h.realRecSvc.registerMeetingParticipant({
      meetingId: 'mtg_guard_1',
      participantId: 'auth_stu_1',
      participantName: 'Student One',
      role: 'STUDENT',
      session: { user: { id: 'auth_stu_1' }, role: 'Student', tenantId: 'ten_1' },
    });

    assert(
      'G01-PARTICIPANT-REG-SUCCESS-REAL-QUERIES',
      'Real registerMeetingParticipant -> real updateMeetingRecordingMetadata({ participantRegistration: true }) succeeds for enrolled student via students.user_id -> students.id -> enrolments.student_id',
      regRes &&
        regRes.canPublish === false &&
        regRes.requiresConsent === true &&
        h.rpcCalls.length === 1 &&
        h.rpcCalls[0].fnName === 'update_fenced_recording_metadata' &&
        h.rpcCalls[0].params.p_status === 'RECORDING' &&
        Array.isArray(h.rpcCalls[0].params.p_metadata.active_participants) &&
        h.rpcCalls[0].params.p_metadata.active_participants.length === 1
    );
  }

  // G02. Real updateMeetingRecordingMetadata({ participantRegistration: true }) blocks status mutation, claim/intent hijack, & cross-tenant access
  {
    const h = buildRealMetadataGuardrailHarness({
      meetingRow: dbMeetingRowLive,
      students: [{ id: 'stu_real_1', user_id: 'auth_stu_1', tenant_id: 'ten_1' }],
      enrolments: [{ id: 'enr_1', cohort_id: 'coh_1', student_id: 'stu_real_1', tenant_id: 'ten_1', status: 'ACTIVE' }],
    });

    const rStatusMut = await h.realQueries.updateMeetingRecordingMetadata(
      'mtg_guard_1',
      'STOPPED',
      { active_participants: [] },
      { participantRegistration: true, session: { user: { id: 'auth_stu_1' }, role: 'Student', tenantId: 'ten_1' } }
    );
    const rClaimHijack = await h.realQueries.updateMeetingRecordingMetadata(
      'mtg_guard_1',
      'RECORDING',
      { processing_claim: { token: 'forged_claim' } },
      { participantRegistration: true, session: { user: { id: 'auth_stu_1' }, role: 'Student', tenantId: 'ten_1' } }
    );
    const rIntentHijack = await h.realQueries.updateMeetingRecordingMetadata(
      'mtg_guard_1',
      'RECORDING',
      { start_intent: { token: 'forged_intent' } },
      { participantRegistration: true, session: { user: { id: 'auth_stu_1' }, role: 'Student', tenantId: 'ten_1' } }
    );
    const rCrossTenant = await h.realQueries.updateMeetingRecordingMetadata(
      'mtg_guard_1',
      'RECORDING',
      { active_participants: [] },
      { participantRegistration: true, session: { user: { id: 'auth_other' }, role: 'Student', tenantId: 'ten_other' } }
    );

    assert(
      'G02-PARTICIPANT-REG-GUARDRAILS-ENFORCED',
      'Real updateMeetingRecordingMetadata({ participantRegistration: true }) blocks status mutation (FORBIDDEN), processing_claim/start_intent injection (FORBIDDEN), and cross-tenant write (MEETING_NOT_FOUND) with 0 RPC calls',
      rStatusMut.success === false &&
        rStatusMut.reason === 'FORBIDDEN' &&
        rClaimHijack.success === false &&
        rClaimHijack.reason === 'FORBIDDEN' &&
        rIntentHijack.success === false &&
        rIntentHijack.reason === 'FORBIDDEN' &&
        rCrossTenant.success === false &&
        rCrossTenant.reason === 'MEETING_NOT_FOUND' &&
        h.rpcCalls.length === 0
    );
  }

  // G03. Real metadata persistence failure propagates fail-closed through join/route.ts with 0 token/URL/secret leak
  {
    const hFail = buildRealMetadataGuardrailHarness({
      meetingRow: dbMeetingRowLive,
      students: [{ id: 'stu_real_1', user_id: 'auth_stu_1', tenant_id: 'ten_1' }],
      enrolments: [{ id: 'enr_1', cohort_id: 'coh_1', student_id: 'stu_real_1', tenant_id: 'ten_1', status: 'ACTIVE' }],
      rpcThrows: true,
    });

    const sfuMod = loadTsModule('lib/meetings/sfu.ts', {});
    const realSfu = new sfuMod.LiveKitService({
      url: 'wss://lk-guard.clasptek.local',
      apiKey: 'GUARD_KEY',
      apiSecret: 'GUARD_SECRET_DO_NOT_LEAK_XYZ',
    });

    const joinRoute = loadTsModule('app/api/meetings/join/route.ts', {
      '@/lib/auth/server': {
        getAuthoritativeSession: async () => ({
          user: { id: 'auth_stu_1', email: 'stu@clasptek.org', user_metadata: { full_name: 'Student One' } },
          role: 'Student',
          tenantId: 'ten_1',
        }),
      },
      '@/lib/supabase/server': { createServerClient: async () => hFail.studentSb },
      '@/lib/meetings/sfu': { getSFUService: () => realSfu },
      '@/lib/meetings/recording-service': hFail.realRecSvc,
      '@/lib/meetings/queries': hFail.realQueries,
    });

    const res = await joinRoute.POST({ json: async () => ({ meetingId: 'mtg_guard_1' }) });
    const serialized = JSON.stringify(res.body);

    assert(
      'G03-METADATA-PERSIST-FAIL-PROPAGATES-NO-LEAK',
      'Metadata RPC failure propagates through real queries -> real registerMeetingParticipant -> real join route as 503 PARTICIPANT_REGISTRATION_FAILED with 0 token/serverUrl/secret leak',
      res.status === 503 &&
        res.body.error === 'PARTICIPANT_REGISTRATION_FAILED' &&
        !res.body.token &&
        !res.body.serverUrl &&
        !serialized.includes('RPC_TIMEOUT_INTERNAL_SECRET_DSN') &&
        !serialized.includes('GUARD_SECRET_DO_NOT_LEAK_XYZ') &&
        hFail.rpcCalls.length === 1
    );
  }

  // G04. Legacy broken assumption (auth.users.id === enrolments.student_id without students row) MUST be rejected by real registerMeetingParticipant()
  {
    const legacyStudentSb = createStudentSupabaseMock({
      students: [], // No students.user_id -> students.id row!
      enrolments: [{ id: 'enr_legacy', cohort_id: 'coh_1', student_id: 'auth_stu_1', tenant_id: 'ten_1', status: 'ACTIVE' }],
    });
    let writeCount = 0;
    const recSvcDirect = loadTsModule('lib/meetings/recording-service.ts', {
      '@/lib/supabase/server': { createServerClient: async () => legacyStudentSb, createSupabaseServiceClient: () => ({}) },
      '@/lib/meetings/queries': {
        getMeetingById: async () => ({
          data: {
            id: 'mtg_guard_1',
            tenantId: 'ten_1',
            publicId: 'mtg-guard-1',
            cohortId: 'coh_1',
            participantAccess: 'COHORT_ONLY',
            status: 'LIVE',
            recordingStatus: 'RECORDING',
            recordingMetadata: { active_participants: [] },
          },
          error: null,
        }),
        updateMeetingRecordingMetadata: async () => {
          writeCount++;
          return { success: true, error: null };
        },
      },
    });

    let err = null;
    try {
      await recSvcDirect.registerMeetingParticipant({
        meetingId: 'mtg_guard_1',
        participantId: 'auth_stu_1',
        participantName: 'Legacy Assumption Student',
        role: 'STUDENT',
        session: { user: { id: 'auth_stu_1' }, role: 'Student', tenantId: 'ten_1' },
      });
    } catch (e) {
      err = e;
    }

    assert(
      'G04-AUTH-UUID-NOT-EQUAL-STUDENT-ID-ENFORCED',
      'Enrolment seeded directly with auth.users.id (no students.user_id -> students.id mapping) is strictly rejected by real registerMeetingParticipant (403 FORBIDDEN, 0 metadata writes)',
      Boolean(err) && err.statusCode === 403 && err.code === 'FORBIDDEN' && writeCount === 0
    );
  }

  // ---------------------------------------------------------------------------
  // 4. PA-57-02B — REAL createGuestRequest() & listGuestRequestsForMeeting()
  // ---------------------------------------------------------------------------
  console.log('\n[4] PA-57-02B — Real Guest-Request Creation & Listing Service Coverage');

  function buildGuestRequestsHarness({
    simulateInsertError = false,
    simulateInsertMismatch = false,
    simulateListError = false,
    simulateListThrow = false,
    sfuInstance = null,
    meetingLookup = null,
  } = {}) {
    const guestRows = [];
    const listSelectColumns = [];

    const makeSbClient = () => ({
      from: (table) => {
        if (table === 'meetings' && meetingLookup) {
          const filters = {};
          const chain = {
            select: () => chain,
            eq: (col, val) => {
              filters[col] = val;
              return chain;
            },
            is: () => chain,
            maybeSingle: async () => {
              const res = await meetingLookup(filters.public_id);
              if (!res || !res.data) return { data: null, error: res?.error || null };
              const m = res.data;
              if (filters.tenant_id !== undefined && m.tenantId !== filters.tenant_id) {
                return { data: null, error: null };
              }
              return {
                data: {
                  id: m.id,
                  tenant_id: m.tenantId,
                  public_id: m.publicId,
                  participant_access: m.participantAccess,
                  facilitator_id: m.facilitatorId || null,
                  cohort_id: m.cohortId || null,
                  provider: m.sfuProvider || 'livekit',
                  status: m.status,
                  deleted_at: null,
                },
                error: null,
              };
            },
          };
          return chain;
        }
        if (table !== 'meeting_guest_requests') {
          return {
            select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
          };
        }
        return {
          insert: (row) => ({
            select: () => ({
              single: async () => {
                if (simulateInsertError) {
                  return { data: null, error: { message: 'insert_db_error_internal' } };
                }
                if (simulateInsertMismatch) {
                  return { data: { id: 'wrong_id' }, error: null };
                }
                guestRows.push({ ...row, livekit_token: null, livekit_server_url: null, decided_at: null, decided_by: null });
                return { data: { id: row.id }, error: null };
              },
            }),
          }),
          select: (cols) => {
            listSelectColumns.push(cols);
            const filters = {};
            const chain = {
              eq: (col, val) => {
                filters[col] = val;
                return chain;
              },
              order: async () => {
                if (simulateListThrow) throw new Error('network_socket_closed');
                if (simulateListError) return { data: null, error: { message: 'select_permission_denied' } };
                const matched = guestRows.filter((r) =>
                  Object.entries(filters).every(([k, v]) => r[k] === v)
                );
                // Project only requested non-secret columns (simulating column-level SELECT)
                const colList = String(cols)
                  .split(',')
                  .map((c) => c.trim())
                  .filter(Boolean);
                const projected = matched.map((r) => {
                  const obj = {};
                  for (const c of colList) obj[c] = r[c];
                  return obj;
                });
                return { data: projected, error: null };
              },
              maybeSingle: async () => {
                const hit = guestRows.find((r) =>
                  Object.entries(filters).every(([k, v]) => r[k] === v)
                );
                return { data: hit ? { ...hit } : null, error: null };
              },
            };
            return chain;
          },
          update: (patch) => {
            const filters = {};
            const chain = {
              eq: (col, val) => {
                filters[col] = val;
                return chain;
              },
              select: () => ({
                maybeSingle: async () => {
                  const idx = guestRows.findIndex((r) =>
                    Object.entries(filters).every(([k, v]) => r[k] === v)
                  );
                  if (idx === -1) return { data: null, error: null };
                  guestRows[idx] = { ...guestRows[idx], ...patch };
                  return { data: { id: guestRows[idx].id, status: guestRows[idx].status }, error: null };
                },
              }),
            };
            return chain;
          },
        };
      },
    });

    const mocks = {
      '@/lib/supabase/server': {
        createServerClient: async () => makeSbClient(),
        createSupabaseServiceClient: () => makeSbClient(),
      },
      '@/lib/meetings/sfu': {
        getSFUService: () => {
          if (sfuInstance) return sfuInstance;
          throw new Error('SFU not configured in test');
        },
      },
    };
    if (meetingLookup) {
      mocks['@/lib/meetings/queries'] = { getMeetingById: meetingLookup };
    }

    const guestSvc = loadTsModule('lib/meetings/guest-requests.ts', mocks);
    return { guestSvc, guestRows, listSelectColumns };
  }

  // GR01. Real createGuestRequest() happy path + lookupGuestRequestByToken()
  {
    const h = buildGuestRequestsHarness();
    const res = await h.guestSvc.createGuestRequest({
      tenantId: 'ten_a',
      meetingId: 'mtg_a_1',
      meetingPublicId: 'mtg-pub-a1',
      guestName: '  Dr. Ada Lovelace  ',
      guestEmail: '  ADA@Computing.ORG  ',
      guestOrganization: '  Analytical Engines  ',
    });

    const persisted = h.guestRows[0];
    const lookup = await h.guestSvc.lookupGuestRequestByToken(res.requestId, res.requestToken);

    assert(
      'GR01-CREATE-GUEST-HAPPY-PATH',
      'Real createGuestRequest() persists PENDING tenant/meeting-scoped record with greq_ ID, 64-hex token, normalized fields, zero LiveKit token; lookupGuestRequestByToken() returns record',
      res.success === true &&
        res.requestId.startsWith('greq_') &&
        /^[0-9a-f]{64}$/.test(res.requestToken) &&
        h.guestRows.length === 1 &&
        persisted.tenant_id === 'ten_a' &&
        persisted.meeting_id === 'mtg_a_1' &&
        persisted.meeting_public_id === 'mtg-pub-a1' &&
        persisted.guest_name === 'Dr. Ada Lovelace' &&
        persisted.guest_email === 'ada@computing.org' &&
        persisted.guest_organization === 'Analytical Engines' &&
        persisted.status === 'PENDING' &&
        persisted.livekit_token === null &&
        lookup.ok === true &&
        lookup.data &&
        lookup.data.id === res.requestId &&
        lookup.data.status === 'PENDING' &&
        lookup.data.livekitToken === null
    );
  }

  // GR02. Real createGuestRequest() fails closed on DB insert error or mismatched returned ID
  {
    const hErr = buildGuestRequestsHarness({ simulateInsertError: true });
    const rErr = await hErr.guestSvc.createGuestRequest({
      tenantId: 'ten_a',
      meetingId: 'mtg_a_1',
      meetingPublicId: 'mtg-pub-a1',
      guestName: 'Guest Fail',
      guestEmail: 'fail@example.com',
    });

    const hMis = buildGuestRequestsHarness({ simulateInsertMismatch: true });
    const rMis = await hMis.guestSvc.createGuestRequest({
      tenantId: 'ten_a',
      meetingId: 'mtg_a_1',
      meetingPublicId: 'mtg-pub-a1',
      guestName: 'Guest Mismatch',
      guestEmail: 'mis@example.com',
    });

    assert(
      'GR02-CREATE-GUEST-PERSISTENCE-FAIL-CLOSED',
      'Real createGuestRequest() fails closed on DB error or unconfirmed row ID (empty requestId/requestToken, sanitized error)',
      rErr.success === false &&
        rErr.requestId === '' &&
        rErr.requestToken === '' &&
        !String(rErr.error).includes('insert_db_error_internal') &&
        rMis.success === false &&
        rMis.requestId === '' &&
        rMis.requestToken === ''
    );
  }

  // GR03. Real listGuestRequestsForMeeting() enforces tenant/meeting scope, empty result, secret scrubbing & DB error propagation
  {
    const h = buildGuestRequestsHarness();
    await h.guestSvc.createGuestRequest({
      tenantId: 'ten_a',
      meetingId: 'mtg_a_1',
      meetingPublicId: 'mtg-pub-a1',
      guestName: 'Tenant A Meeting 1 Guest',
      guestEmail: 'a1@example.com',
    });
    await h.guestSvc.createGuestRequest({
      tenantId: 'ten_a',
      meetingId: 'mtg_a_2',
      meetingPublicId: 'mtg-pub-a2',
      guestName: 'Tenant A Meeting 2 Guest',
      guestEmail: 'a2@example.com',
    });
    await h.guestSvc.createGuestRequest({
      tenantId: 'ten_b',
      meetingId: 'mtg_b_1',
      meetingPublicId: 'mtg-pub-a1', // same publicId, different tenant!
      guestName: 'Tenant B Guest',
      guestEmail: 'b1@example.com',
    });

    const listA1 = await h.guestSvc.listGuestRequestsForMeeting('mtg-pub-a1', 'ten_a');
    const listEmpty = await h.guestSvc.listGuestRequestsForMeeting('mtg-pub-nonexistent', 'ten_a');

    const hDbErr = buildGuestRequestsHarness({ simulateListError: true });
    const listDbErr = await hDbErr.guestSvc.listGuestRequestsForMeeting('mtg-pub-a1', 'ten_a');

    const hThrow = buildGuestRequestsHarness({ simulateListThrow: true });
    const listThrow = await hThrow.guestSvc.listGuestRequestsForMeeting('mtg-pub-a1', 'ten_a');

    const usedSelect = h.listSelectColumns[0] || '';

    assert(
      'GR03-LIST-GUEST-SCOPING-EMPTY-SECRETS-ERROR',
      'Real listGuestRequestsForMeeting() scopes strictly by tenant+meeting, scrubs requestToken/livekitToken, handles empty results, and propagates DB/network failures as ok:false',
      listA1.ok === true &&
        Array.isArray(listA1.requests) &&
        listA1.requests.length === 1 &&
        listA1.requests[0].guestEmail === 'a1@example.com' &&
        listA1.requests[0].requestToken === '' &&
        listA1.requests[0].livekitToken === null &&
        listA1.requests[0].livekitServerUrl === null &&
        !usedSelect.includes('request_token') &&
        !usedSelect.includes('livekit_token') &&
        listEmpty.ok === true &&
        Array.isArray(listEmpty.requests) &&
        listEmpty.requests.length === 0 &&
        listDbErr.ok === false &&
        !('requests' in listDbErr) &&
        listThrow.ok === false &&
        !('requests' in listThrow)
    );
  }

  // ---------------------------------------------------------------------------
  // 5. PA-57-02C — DIRECT REAL GUEST LIVEKIT JWT CLAIMS & 7,200s TTL
  // ---------------------------------------------------------------------------
  console.log('\n[5] PA-57-02C — Direct Real GUEST LiveKit JWT Claims & 7,200s TTL');

  const GUEST_LK_URL = 'wss://livekit-guest-test.clasptek.local';
  const GUEST_LK_KEY = 'API_GUEST_KEY_58';
  const GUEST_LK_SECRET = 'SECRET_GUEST_SIGNING_KEY_58_DO_NOT_EXPOSE_XYZ';

  const sfuMod = loadTsModule('lib/meetings/sfu.ts', {});
  const realSfu = new sfuMod.LiveKitService({
    url: GUEST_LK_URL,
    apiKey: GUEST_LK_KEY,
    apiSecret: GUEST_LK_SECRET,
  });

  // GJ01. Full real decideGuestRequest('APPROVE') -> real LiveKitService.generateParticipantToken() -> decoded & signature-verified JWT
  {
    const h = buildGuestRequestsHarness({
      sfuInstance: realSfu,
      meetingLookup: async (pubId) => ({
        data:
          pubId === 'mtg-pub-jwt-1'
            ? {
                id: 'mtg_jwt_1',
                tenantId: 'ten_a',
                publicId: 'mtg-pub-jwt-1',
                participantAccess: 'PUBLIC_TOKEN',
                facilitatorId: 'pers_fac_1',
                cohortId: 'coh_1',
                sfuProvider: 'livekit',
                status: 'LIVE',
              }
            : null,
        error: null,
      }),
    });

    const created = await h.guestSvc.createGuestRequest({
      tenantId: 'ten_a',
      meetingId: 'mtg_jwt_1',
      meetingPublicId: 'mtg-pub-jwt-1',
      guestName: 'External Reviewer',
      guestEmail: 'reviewer@partner.org',
    });

    // Intercept runtime dynamic import('@/lib/meetings/queries') inside decideGuestRequest (guest-requests.ts:384)
    const origLoad = Module._load;
    let decisionRes;
    Module._load = function patchedDynamicImport(request) {
      if (request === '@/lib/meetings/queries') {
        return {
          getMeetingById: async (pubId) => ({
            data:
              pubId === 'mtg-pub-jwt-1'
                ? {
                    id: 'mtg_jwt_1',
                    tenantId: 'ten_a',
                    publicId: 'mtg-pub-jwt-1',
                    participantAccess: 'PUBLIC_TOKEN',
                    facilitatorId: 'pers_fac_1',
                    cohortId: 'coh_1',
                    sfuProvider: 'livekit',
                    status: 'LIVE',
                  }
                : null,
            error: null,
          }),
        };
      }
      return origLoad.apply(this, arguments);
    };
    try {
      decisionRes = await h.guestSvc.decideGuestRequest({
        requestId: created.requestId,
        decision: 'APPROVE',
        deciderUserId: 'uid_super_admin_1',
        deciderRole: 'Super Admin',
        tenantId: 'ten_a',
        meetingPublicId: 'mtg-pub-jwt-1',
      });
    } finally {
      Module._load = origLoad;
    }

    const approvedRecord = await h.guestSvc.lookupGuestRequestByToken(created.requestId, created.requestToken);
    const jwt = decodeAndVerifyHs256Jwt(approvedRecord.data?.livekitToken, GUEST_LK_SECRET);
    const meta = jwt.payload ? JSON.parse(jwt.payload.metadata) : null;
    const ttl = jwt.payload ? jwt.payload.exp - (jwt.payload.nbf + 5) : -1;
    const decisionSerialized = JSON.stringify(decisionRes);

    // Also verify listGuestRequestsForMeeting STILL hides livekit_token even after approval!
    const hostListAfterApprove = await h.guestSvc.listGuestRequestsForMeeting('mtg-pub-jwt-1', 'ten_a');

    assert(
      'GJ01-REAL-GUEST-JWT-CLAIMS-AND-7200S-TTL',
      'Real decideGuestRequest(APPROVE) -> real LiveKitService signs HS256 GUEST JWT with sub=guest_<id>, room=meetingPublicId, roomAdmin=false, roomCreate=false, exact 7200s TTL, and zero secret/token leak in host decision or list responses',
      decisionRes.success === true &&
        decisionRes.status === 'APPROVED' &&
        !('livekitToken' in decisionRes) &&
        !decisionSerialized.includes(GUEST_LK_SECRET) &&
        approvedRecord.ok === true &&
        approvedRecord.data.status === 'APPROVED' &&
        approvedRecord.data.livekitServerUrl === GUEST_LK_URL &&
        jwt.validSig === true &&
        jwt.header.alg === 'HS256' &&
        jwt.payload.sub === `guest_${created.requestId}` &&
        jwt.payload.iss === GUEST_LK_KEY &&
        jwt.payload.video.room === 'mtg-pub-jwt-1' &&
        jwt.payload.video.roomJoin === true &&
        jwt.payload.video.roomAdmin === false &&
        jwt.payload.video.roomCreate === false &&
        ttl === 7200 &&
        meta &&
        meta.role === 'GUEST' &&
        meta.isHost === false &&
        !JSON.stringify(jwt.payload).includes(GUEST_LK_SECRET) &&
        hostListAfterApprove.ok === true &&
        hostListAfterApprove.requests.length === 1 &&
        hostListAfterApprove.requests[0].livekitToken === null &&
        hostListAfterApprove.requests[0].requestToken === ''
    );
  }

  // GJ02. Guest role cannot escalate to host/admin claims even if isHost: true is mistakenly passed to LiveKitService
  {
    const escalatedAttempt = await realSfu.generateParticipantToken({
      roomId: 'mtg-pub-jwt-2',
      participantId: 'guest_greq_escalate',
      participantName: 'Escalation Probe (Guest)',
      isHost: true, // hostile/buggy attempt to elevate a GUEST!
      role: 'GUEST',
    });
    const jwt = decodeAndVerifyHs256Jwt(escalatedAttempt.token, GUEST_LK_SECRET);
    const meta = jwt.payload ? JSON.parse(jwt.payload.metadata) : null;
    const ttl = jwt.payload ? jwt.payload.exp - (jwt.payload.nbf + 5) : -1;

    assert(
      'GJ02-GUEST-CANNOT-ESCALATE-TO-HOST-ADMIN',
      'Real LiveKitService enforces roomAdmin=false, roomCreate=false, metadata.isHost=false, and default 7200s TTL for role=GUEST even if isHost:true is passed',
      jwt.validSig === true &&
        jwt.payload.video.roomAdmin === false &&
        jwt.payload.video.roomCreate === false &&
        meta.role === 'GUEST' &&
        meta.isHost === false &&
        ttl === 7200
    );
  }

  console.log('\n========================================================================');
  console.log(` PHASE 2B.6.58 (AUTH-1Z) RESULT: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log(' DISCLAIMER: Offline mocked persistence & in-process HS256 JWT signing ONLY.');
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
