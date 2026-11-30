'use strict';

/**
 * scripts/test_phase2b655_auth1w_f54_targeted_remediation.js
 * Offline behavioral regression suite for CLASPTEK Phase 2B.6.55 (AUTH-1W):
 * - F-54-01: RFC 3986 nonempty optional query-string validation in lib/meetings/google-meet-url.ts
 *   and uniform propagation across all production call sites without weakening DEC-50-02..DEC-50-07.
 * - F-54-02: Mid-join canPublish tightening and participant-token re-signing branch in
 *   app/api/meetings/join/route.ts wired to real lib/meetings/recording-service.ts and
 *   real lib/meetings/sfu.ts LiveKitService JWT signing.
 *
 * DISCLAIMER: Offline mocked persistence & in-process JWT signing ONLY.
 * Does NOT prove live PostgreSQL RLS/RPCs, live LiveKit server verification, live Google/Resend APIs,
 * or multi-instance concurrency.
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

function decodeJwtPayload(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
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
  console.log(' CLASPTEK PHASE 2B.6.55 (AUTH-1W) — F-54-01 & F-54-02 REMEDIATION SUITE');
  console.log('========================================================================');

  // Phase 2B.6.64 (AUTH-25 / R-11): Historical Markdown & pre-merge SHA-256 bookkeeping removed for clean-branch CI independence.

  // ---------------------------------------------------------------------------
  // 2. F-54-01 — GOOGLE MEET OPTIONAL QUERY-STRING VALIDATION HARDENING
  // ---------------------------------------------------------------------------
  console.log('\n[2] F-54-01 — Google Meet Optional Query-String Validation Hardening');

  const gmUrlMod = loadTsModule('lib/meetings/google-meet-url.ts', {});
  const gmMod = loadTsModule('lib/meetings/google-meet.ts', {});
  const prMod = loadTsModule('lib/meetings/provider-readiness.ts', {
    '@/lib/meetings/sfu': { getSFUService: () => ({}) },
  });
  const queriesMod = loadTsModule('lib/meetings/queries.ts', {
    '@/lib/auth/server': { getAuthoritativeSession: async () => null },
    '@/lib/supabase/server': { createServerClient: async () => ({}), createSupabaseServiceClient: () => ({}) },
  });

  const acceptedCases = [
    ['Q01-NO-QUERY', 'https://meet.google.com/abc-defg-hij', 'No query string accepted'],
    ['Q02-SINGLE-PARAM', 'https://meet.google.com/abc-defg-hij?authuser=0', 'Single valid query parameter accepted'],
    [
      'Q03-MULTI-PARAM-ARBITRARY',
      'https://meet.google.com/abc-defg-hij?authuser=0&hs=122&pli=1&custom_key=a+b:c/d@e',
      'Multiple valid query parameters (no allowlist) accepted',
    ],
    [
      'Q04-ENCODED-SPACE-PCT20',
      'https://meet.google.com/abc-defg-hij?name=John%20Doe&course=CS%20101',
      'RFC 3986 percent-encoded space (%20) explicitly accepted and preserved verbatim',
    ],
  ];

  for (const [id, url, desc] of acceptedCases) {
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
      desc,
      gmUrlMod.isValidGoogleMeetUrl(url) === true &&
        gmMod.isValidGoogleMeetUrl(url) === true &&
        gmMod.normalizeGoogleMeetUrl(`  ${url}  `) === url &&
        rPr.ready === true &&
        rPr.redirectUrl === url &&
        mapped.sfuProvider === 'google_meet'
    );
  }

  const rejectedGroups = [
    [
      'Q05-BARE-QUERY-DELIMITER',
      'Bare trailing "?" (with or without trailing whitespace) rejected',
      ['https://meet.google.com/abc-defg-hij?', 'https://meet.google.com/abc-defg-hij?   '],
    ],
    [
      'Q06-RAW-SPACE-IN-QUERY',
      'Raw ASCII space inside query string rejected',
      ['https://meet.google.com/abc-defg-hij?a=1 b=2', 'https://meet.google.com/abc-defg-hij?name=John Doe'],
    ],
    [
      'Q07-RAW-TAB-CRLF-NBSP',
      'Raw tab, CR, LF, and NBSP whitespace inside query string rejected',
      [
        'https://meet.google.com/abc-defg-hij?a=1\tb=2',
        'https://meet.google.com/abc-defg-hij?a=1\nb=2',
        'https://meet.google.com/abc-defg-hij?a=1\rb=2',
        'https://meet.google.com/abc-defg-hij?a=1\u00A0b=2',
      ],
    ],
    [
      'Q08-CONTROL-CHARS-IN-QUERY',
      'ASCII and Unicode control characters in query string rejected',
      [
        'https://meet.google.com/abc-defg-hij?a=1\u0000b=2',
        'https://meet.google.com/abc-defg-hij?a=1\u001Fb=2',
        'https://meet.google.com/abc-defg-hij?a=1\u007Fb=2',
        'https://meet.google.com/abc-defg-hij?a=1\u0085b=2',
      ],
    ],
    [
      'Q09-MALFORMED-PERCENT-ENCODING',
      'Malformed percent-encoding sequences in query string rejected',
      [
        'https://meet.google.com/abc-defg-hij?a=%2',
        'https://meet.google.com/abc-defg-hij?a=%ZZ',
        'https://meet.google.com/abc-defg-hij?a=1%',
        'https://meet.google.com/abc-defg-hij?a=%%20',
        'https://meet.google.com/abc-defg-hij?a=%2G',
        'https://meet.google.com/abc-defg-hij?a=% 0',
      ],
    ],
    [
      'Q10-NON-RFC3986-QUERY-CHARS',
      'Unsafe non-RFC-3986 characters (<, >, ", \\, |, ^, `) in query rejected',
      [
        'https://meet.google.com/abc-defg-hij?a=<script>',
        'https://meet.google.com/abc-defg-hij?a="quoted"',
        'https://meet.google.com/abc-defg-hij?a=1\\2',
        'https://meet.google.com/abc-defg-hij?a=foo|bar',
        'https://meet.google.com/abc-defg-hij?a=foo^bar',
      ],
    ],
    [
      'Q11-FRAGMENTS-REJECTED',
      'Fragments (bare and combined with valid query) remain rejected',
      ['https://meet.google.com/abc-defg-hij#frag', 'https://meet.google.com/abc-defg-hij?authuser=0#frag'],
    ],
    [
      'Q12-DEC50-HOST-PORT-CRED-CODE-PRESERVED',
      'DEC-50-02..DEC-50-07 host, protocol, credential, port, and code rejections preserved',
      [
        'http://meet.google.com/abc-defg-hij',
        'https://sub.meet.google.com/abc-defg-hij',
        'https://meet.google.com.evil.com/abc-defg-hij',
        'https://user:pass@meet.google.com/abc-defg-hij',
        'https://@meet.google.com/abc-defg-hij',
        'https://meet.google.com:443/abc-defg-hij',
        'https://meet.google.com:8080/abc-defg-hij',
        'https://meet%2egoogle.com/abc-defg-hij',
        'https://meet.google.com./abc-defg-hij',
        'https://MEET.GOOGLE.COM/abc-defg-hij',
        'https://meet.google.com/ABC-DEFG-HIJ',
        'https://meet.google.com/---',
        'https://meet.google.com/abc-defg-hij/',
      ],
    ],
  ];

  for (const [id, desc, urls] of rejectedGroups) {
    let allRejected = true;
    let firstBad = '';
    for (const url of urls) {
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
        normThrew = Boolean(e && e.code === 'INVALID_GOOGLE_MEET_URL');
      }
      if (
        gmUrlMod.isValidGoogleMeetUrl(url) !== false ||
        gmMod.isValidGoogleMeetUrl(url) !== false ||
        !normThrew ||
        rPr.ready !== false ||
        rPr.status !== 400 ||
        rPr.error !== 'INVALID_MEETING_URL' ||
        mapped.sfuProvider !== 'unknown'
      ) {
        allRejected = false;
        firstBad = JSON.stringify(url);
        break;
      }
    }
    assert(id, desc, allRejected, firstBad ? `Unexpected acceptance of ${firstBad}` : '');
  }

  // Q13. End-to-end route propagation for F-54-01 bad queries (create, action START, join, invite)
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
      const badQueryUrls = [
        'https://meet.google.com/abc-defg-hij?',
        'https://meet.google.com/abc-defg-hij?a=1 b=2',
        'https://meet.google.com/abc-defg-hij?a=%ZZ',
      ];
      let routesFailClosed = true;
      let detail = '';

      for (const badUrl of badQueryUrls) {
        const mtg = {
          id: 'mtg_f54_1',
          publicId: 'mtg-f54-1',
          tenantId: 'ten_1',
          title: 'F54 Query Test',
          status: 'SCHEDULED',
          sfuProvider: 'google_meet',
          providerRoomUrl: badUrl,
          deletedAt: null,
          settings: {},
        };

        const createRoute = loadTsModule('app/api/meetings/create/route.ts', {
          '@/lib/auth/server': { getAuthoritativeSession: async () => ({ user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' }) },
          '@/lib/supabase/server': { createServerClient: async () => ({}) },
          '@/lib/meetings/sfu': { getSFUService: () => ({}) },
          '@/lib/meetings/queries': { saveMeetingRecord: async () => ({ success: true }) },
        });
        const rCreate = await createRoute.POST({
          json: async () => ({ title: 'T', provider: 'google_meet', customGoogleMeetUrl: badUrl }),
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
          json: async () => ({ action: 'START_MEETING', meetingId: 'mtg_f54_1' }),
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
        const rJoin = await joinRoute.POST({ json: async () => ({ meetingId: 'mtg_f54_1' }) });

        const inviteRoute = loadTsModule('app/api/meetings/invite/route.ts', {
          '@/lib/auth/server': { requireAuth: async () => ({ session: { user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' } }) },
          '@/lib/ess/queries': { getAuthoritativePersonnel: async () => null },
          '@/lib/meetings/queries': { getMeetingById: async () => ({ data: mtg, error: null }) },
        });
        const rInvite = await inviteRoute.POST({
          json: async () => ({ meetingId: 'mtg_f54_1', recipients: ['student@clasptek.org'] }),
        });

        if (
          rCreate.status !== 400 ||
          rCreate.body.error !== 'INVALID_GOOGLE_MEET_URL' ||
          rAct.status !== 400 ||
          rAct.body.error !== 'INVALID_MEETING_URL' ||
          actUpdates !== 0 ||
          rJoin.status !== 400 ||
          rJoin.body.error !== 'INVALID_MEETING_URL' ||
          rJoin.body.redirectUrl ||
          joinUpdates !== 0 ||
          rInvite.status !== 400 ||
          rInvite.body.error !== 'INVALID_MEETING_URL' ||
          rInvite.body.fallbackMailto
        ) {
          routesFailClosed = false;
          detail = `Route did not fail closed for ${badUrl}`;
          break;
        }
      }

      // Confirm valid %20 query succeeds at invite route
      const validInviteRoute = loadTsModule('app/api/meetings/invite/route.ts', {
        '@/lib/auth/server': { requireAuth: async () => ({ session: { user: { id: 'u1' }, role: 'Super Admin', tenantId: 'ten_1' } }) },
        '@/lib/ess/queries': { getAuthoritativePersonnel: async () => null },
        '@/lib/meetings/queries': {
          getMeetingById: async () => ({
            data: {
              id: 'mtg_f54_ok',
              publicId: 'mtg-f54-ok',
              tenantId: 'ten_1',
              title: 'Valid Encoded Query',
              sfuProvider: 'google_meet',
              providerRoomUrl: 'https://meet.google.com/abc-defg-hij?name=John%20Doe&authuser=0',
            },
            error: null,
          }),
        },
      });
      const callsBeforeValid = fetchCalls;
      const rValidInvite = await validInviteRoute.POST({
        json: async () => ({ meetingId: 'mtg_f54_ok', recipients: ['student@clasptek.org'] }),
      });

      assert(
        'Q13-ALL-ROUTES-PROPAGATE-F54-01',
        'Create, action START, join, and invite routes reject bare "?", raw space, and malformed "%ZZ" (0 DB updates, 0 Resend calls) and accept "%20" query',
        routesFailClosed && callsBeforeValid === 0 && rValidInvite.status === 200 && fetchCalls === 1,
        detail
      );
    } finally {
      global.fetch = origFetch;
      if (origResend === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = origResend;
    }
  }

  // Q14. Isomorphic purity check
  {
    const urlHelperSrc = fs.readFileSync(path.join(ROOT, 'lib/meetings/google-meet-url.ts'), 'utf8');
    const modalSrc = fs.readFileSync(path.join(ROOT, 'components/meetings/ShareMeetingModal.tsx'), 'utf8');
    assert(
      'Q14-ISOMORPHIC-VALIDATOR-PURE',
      'lib/meetings/google-meet-url.ts remains pure isomorphic (zero Node-only imports) and used by ShareMeetingModal',
      !urlHelperSrc.includes("from 'crypto'") &&
        !urlHelperSrc.includes("from 'fs'") &&
        !urlHelperSrc.includes('require(') &&
        modalSrc.includes("from '@/lib/meetings/google-meet-url'")
    );
  }

  // ---------------------------------------------------------------------------
  // 3. F-54-02 — MID-JOIN canPublish TIGHTENING & REAL TOKEN RE-SIGNING
  // ---------------------------------------------------------------------------
  console.log('\n[3] F-54-02 — Mid-Join canPublish Tightening & Real Token Re-Signing');

  const sfuMod = loadTsModule('lib/meetings/sfu.ts', {});
  const TEST_LK_KEY = 'API_F54_KEY_DO_NOT_LEAK';
  const TEST_LK_SECRET = 'SECRET_F54_SIGNING_KEY_0123456789_DO_NOT_LEAK';
  const TEST_LK_URL = 'wss://livekit-f54.clasptek.local';

  function buildEndToEndJoinHarness({
    role = 'Super Admin',
    userId = 'u_host_f54',
    tenantId = 'ten_f54',
    initialMeeting,
    supabaseMock = createStudentSupabaseMock(),
    onBeforeRegisterRead = null,
    failSecondSign = false,
  }) {
    // Live mutable meeting state shared across join/route.ts and real recording-service.ts
    let dbMeeting = JSON.parse(JSON.stringify(initialMeeting));
    let getMeetingCallCount = 0;
    const events = [];
    const statusUpdates = [];
    const metadataWrites = [];
    const tokenCalls = [];
    const issuedTokens = [];

    const realSfu = new sfuMod.LiveKitService({
      url: TEST_LK_URL,
      apiKey: TEST_LK_KEY,
      apiSecret: TEST_LK_SECRET,
    });

    const wrappedSfu = {
      generateParticipantToken: async (params) => {
        const callIndex = tokenCalls.length + 1;
        tokenCalls.push({ ...params });
        events.push(`token#${callIndex}:canPublish=${params.canPublish}`);
        if (failSecondSign && callIndex === 2) {
          throw new Error(`LIVEKIT_INTERNAL_SIGNING_FAILURE:${TEST_LK_SECRET}`);
        }
        const res = await realSfu.generateParticipantToken(params);
        issuedTokens.push(res.token);
        return res;
      },
    };

    const sharedQueries = {
      getMeetingById: async () => {
        getMeetingCallCount++;
        if (getMeetingCallCount === 2 && typeof onBeforeRegisterRead === 'function') {
          onBeforeRegisterRead(dbMeeting);
        }
        return { data: JSON.parse(JSON.stringify(dbMeeting)), error: null };
      },
      verifyFacilitatorMeetingAccess: async () => ({
        authorized: true,
        personnelId: 'per_fac_f54',
        assignmentSource: 'DIRECT',
      }),
      updateMeetingStatus: async (id, st) => {
        events.push(`updateMeetingStatus:${st}`);
        statusUpdates.push({ id, status: st });
        dbMeeting.status = st;
        return { success: true, alreadyLive: false, error: null };
      },
      updateMeetingRecordingMetadata: async (meetingId, recStatus, metaUpdates, opts) => {
        events.push('updateMeetingRecordingMetadata');
        metadataWrites.push({ meetingId, recStatus, metaUpdates, opts });
        dbMeeting.recordingMetadata = {
          ...(dbMeeting.recordingMetadata || {}),
          ...metaUpdates,
        };
        return { success: true, error: null };
      },
    };

    // Load REAL lib/meetings/recording-service.ts wired to the shared stateful DB
    const realRecSvc = loadTsModule('lib/meetings/recording-service.ts', {
      '@/lib/supabase/server': {
        createServerClient: async () => supabaseMock,
        createSupabaseServiceClient: () => ({}),
      },
      '@/lib/meetings/queries': sharedQueries,
    });

    const wrappedRecSvc = {
      registerMeetingParticipant: async (params) => {
        events.push('registerMeetingParticipant:enter');
        const res = await realRecSvc.registerMeetingParticipant(params);
        events.push(`registerMeetingParticipant:exit(canPublish=${res.canPublish})`);
        return res;
      },
    };

    // Load REAL app/api/meetings/join/route.ts wired to realSfu + realRecSvc
    const joinRoute = loadTsModule('app/api/meetings/join/route.ts', {
      '@/lib/auth/server': {
        getAuthoritativeSession: async () => ({
          user: { id: userId, email: 'user@clasptek.org', user_metadata: { full_name: 'F54 User' } },
          role,
          tenantId,
        }),
      },
      '@/lib/supabase/server': { createServerClient: async () => supabaseMock },
      '@/lib/meetings/sfu': { getSFUService: () => wrappedSfu },
      '@/lib/meetings/recording-service': wrappedRecSvc,
      '@/lib/meetings/queries': sharedQueries,
    });

    return {
      joinRoute,
      events,
      statusUpdates,
      metadataWrites,
      tokenCalls,
      issuedTokens,
      getDbMeeting: () => dbMeeting,
    };
  }

  const baseLiveKitMeeting = {
    id: 'mtg_f54_lk_1',
    publicId: 'mtg-f54-lk-1',
    tenantId: 'ten_f54',
    cohortId: 'coh_f54',
    trainingSessionId: 'ts_f54',
    facilitatorId: 'per_fac_f54',
    title: 'F54 Token Re-Signing Session',
    status: 'SCHEDULED',
    participantAccess: 'COHORT_ONLY',
    sfuProvider: 'livekit',
    providerRoomUrl: null,
    recordingStatus: 'NOT_STARTED',
    recordingMetadata: {},
    deletedAt: null,
  };

  // T01. Mid-join consent session activation tightens canPublish (true -> false) & re-signs token
  {
    const h = buildEndToEndJoinHarness({
      role: 'Super Admin',
      userId: 'u_host_f54',
      initialMeeting: baseLiveKitMeeting,
      onBeforeRegisterRead: (m) => {
        // Simulate another host starting consent collection right before registerMeetingParticipant reads DB
        m.recordingMetadata = {
          ...(m.recordingMetadata || {}),
          consent_session: {
            sessionId: 'cs_midjoin_01',
            status: 'PENDING_CONSENT',
            consents: {},
          },
        };
      },
    });

    const res = await h.joinRoute.POST({ json: async () => ({ meetingId: 'mtg_f54_lk_1' }) });
    const serialized = JSON.stringify(res.body);
    const firstTokenPayload = decodeJwtPayload(h.issuedTokens[0]);
    const secondTokenPayload = decodeJwtPayload(h.issuedTokens[1]);
    const returnedPayload = decodeJwtPayload(res.body.token);

    const iTok1 = h.events.indexOf('token#1:canPublish=true');
    const iLive = h.events.indexOf('updateMeetingStatus:LIVE');
    const iRegEnter = h.events.indexOf('registerMeetingParticipant:enter');
    const iRegExit = h.events.indexOf('registerMeetingParticipant:exit(canPublish=false)');
    const iTok2 = h.events.indexOf('token#2:canPublish=false');

    assert(
      'T01-MIDJOIN-TIGHTENING-HOST-CONSENT',
      'Mid-join PENDING_CONSENT activation tightens canPublish true->false, re-signs real JWT with video.canPublish=false, discards permissive token, preserves ordering & leaks no secrets',
      res.status === 200 &&
        res.body.success === true &&
        h.tokenCalls.length === 2 &&
        h.tokenCalls[0].canPublish === true &&
        h.tokenCalls[1].canPublish === false &&
        firstTokenPayload &&
        firstTokenPayload.video.canPublish === true &&
        secondTokenPayload &&
        secondTokenPayload.video.canPublish === false &&
        res.body.token === h.issuedTokens[1] &&
        res.body.token !== h.issuedTokens[0] &&
        !serialized.includes(h.issuedTokens[0]) &&
        !serialized.includes(TEST_LK_SECRET) &&
        !serialized.includes(TEST_LK_KEY) &&
        returnedPayload &&
        returnedPayload.video.canPublish === false &&
        res.body.canPublish === false &&
        res.body.requiresConsent === true &&
        res.body.meeting.status === 'LIVE' &&
        h.statusUpdates.length === 1 &&
        h.metadataWrites.length === 1 &&
        iTok1 >= 0 &&
        iLive > iTok1 &&
        iRegEnter > iLive &&
        iRegExit > iRegEnter &&
        iTok2 > iRegExit
    );
  }

  // T02. Enrolled Student mid-join recording activation (NOT_STARTED -> RECORDING) re-signs token
  {
    const studentSb = createStudentSupabaseMock({
      students: [{ id: 'stu_f54_1', user_id: 'auth_stu_f54_1', tenant_id: 'ten_f54' }],
      enrolments: [{ id: 'enr_f54_1', cohort_id: 'coh_f54', student_id: 'stu_f54_1', tenant_id: 'ten_f54', status: 'ACTIVE' }],
    });

    const h = buildEndToEndJoinHarness({
      role: 'Student',
      userId: 'auth_stu_f54_1',
      initialMeeting: { ...baseLiveKitMeeting, status: 'LIVE' },
      supabaseMock: studentSb,
      onBeforeRegisterRead: (m) => {
        // Simulate recording transitioning to active mid-join
        m.recordingStatus = 'RECORDING';
      },
    });

    const res = await h.joinRoute.POST({ json: async () => ({ meetingId: 'mtg_f54_lk_1' }) });
    const serialized = JSON.stringify(res.body);
    const returnedPayload = decodeJwtPayload(res.body.token);

    assert(
      'T02-MIDJOIN-TIGHTENING-STUDENT-RECORDING',
      'Enrolled Student mid-join RECORDING activation re-signs real JWT with video.canPublish=false, discards permissive token, performs 0 status updates',
      res.status === 200 &&
        res.body.success === true &&
        res.body.isHost === false &&
        h.tokenCalls.length === 2 &&
        h.tokenCalls[0].canPublish === true &&
        h.tokenCalls[1].canPublish === false &&
        res.body.token === h.issuedTokens[1] &&
        !serialized.includes(h.issuedTokens[0]) &&
        !serialized.includes(TEST_LK_SECRET) &&
        returnedPayload &&
        returnedPayload.video.canPublish === false &&
        returnedPayload.video.roomAdmin === false &&
        res.body.canPublish === false &&
        res.body.requiresConsent === true &&
        h.statusUpdates.length === 0
    );
  }

  // T03. Complementary case — no tightening (canPublish stays true): strictly 1 token signed
  {
    const h = buildEndToEndJoinHarness({
      role: 'Super Admin',
      userId: 'u_host_f54',
      initialMeeting: baseLiveKitMeeting,
    });

    const res = await h.joinRoute.POST({ json: async () => ({ meetingId: 'mtg_f54_lk_1' }) });
    const returnedPayload = decodeJwtPayload(res.body.token);

    assert(
      'T03-NO-TIGHTENING-PERMISSIVE-SINGLE-TOKEN',
      'When publishing permission remains true, strictly 1 token is generated (no unnecessary re-sign) with video.canPublish=true',
      res.status === 200 &&
        h.tokenCalls.length === 1 &&
        h.tokenCalls[0].canPublish === true &&
        res.body.token === h.issuedTokens[0] &&
        returnedPayload &&
        returnedPayload.video.canPublish === true &&
        res.body.canPublish === true &&
        res.body.requiresConsent === false
    );
  }

  // T04. Complementary case — already restricted at pre-eval (canPublish stays false): strictly 1 token signed
  {
    const h = buildEndToEndJoinHarness({
      role: 'Super Admin',
      userId: 'u_host_f54',
      initialMeeting: {
        ...baseLiveKitMeeting,
        status: 'LIVE',
        recordingMetadata: {
          consent_session: {
            sessionId: 'cs_pre_01',
            status: 'PENDING_CONSENT',
            consents: {},
          },
        },
      },
    });

    const res = await h.joinRoute.POST({ json: async () => ({ meetingId: 'mtg_f54_lk_1' }) });
    const returnedPayload = decodeJwtPayload(res.body.token);

    assert(
      'T04-NO-TIGHTENING-ALREADY-RESTRICTED-SINGLE-TOKEN',
      'When consent is already PENDING_CONSENT before join, strictly 1 restricted token is generated (no unnecessary re-sign) with video.canPublish=false',
      res.status === 200 &&
        h.tokenCalls.length === 1 &&
        h.tokenCalls[0].canPublish === false &&
        res.body.token === h.issuedTokens[0] &&
        returnedPayload &&
        returnedPayload.video.canPublish === false &&
        res.body.canPublish === false &&
        res.body.requiresConsent === true
    );
  }

  // T05. Mid-join re-signing failure fails closed (503 PARTICIPANT_REGISTRATION_FAILED), zero token/secret leak, no LIVE rollback
  {
    const h = buildEndToEndJoinHarness({
      role: 'Super Admin',
      userId: 'u_host_f54',
      initialMeeting: baseLiveKitMeeting,
      onBeforeRegisterRead: (m) => {
        m.recordingStatus = 'RECORDING';
      },
      failSecondSign: true,
    });

    const res = await h.joinRoute.POST({ json: async () => ({ meetingId: 'mtg_f54_lk_1' }) });
    const serialized = JSON.stringify(res.body);

    assert(
      'T05-RESIGN-FAILURE-FAIL-CLOSED-NO-LEAK',
      'If mid-join token re-signing throws, route returns 503 PARTICIPANT_REGISTRATION_FAILED, leaks neither permissive token nor serverUrl nor secret, and keeps meeting LIVE',
      res.status === 503 &&
        res.body.error === 'PARTICIPANT_REGISTRATION_FAILED' &&
        !res.body.token &&
        !res.body.serverUrl &&
        !serialized.includes(h.issuedTokens[0]) &&
        !serialized.includes(TEST_LK_SECRET) &&
        !serialized.includes('LIVEKIT_INTERNAL_SIGNING_FAILURE') &&
        h.tokenCalls.length === 2 &&
        h.statusUpdates.length === 1 &&
        h.statusUpdates[0].status === 'LIVE' &&
        h.getDbMeeting().status === 'LIVE'
    );
  }

  console.log('\n========================================================================');
  console.log(` PHASE 2B.6.55 (AUTH-1W) RESULT: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log(' DISCLAIMER: Offline mocked persistence & in-process JWT signing ONLY.');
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
