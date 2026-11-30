'use strict';

/**
 * scripts/test_phase2b677_auth38_f75_01_guest_request_authorization.js
 * Focused offline route, service, and client-component regression suite for:
 *   CLASPTEK Phase 2B.6.77 (AUTH-38) — F-75-01 HIGH Public Guest Request Authorization Remediation
 *
 * Executes REAL transpiled modules:
 *   - app/api/meetings/guest/request/route.ts
 *   - app/api/meetings/guest/decision/route.ts
 *   - app/api/meetings/guest/requests/route.ts
 *   - app/api/meetings/guest/status/route.ts
 *   - lib/meetings/guest-requests.ts
 *   - lib/meetings/guest-decision-core.ts
 *   - lib/meetings/sfu.ts
 *   - app/meet/[id]/MeetLandingClient.tsx (React 19 SSR + interactive hook driver)
 *
 * Covers all 27 mandatory AUTH-38 Section 9 test scenarios (T01-T27) plus
 * defense-in-depth GuestDecisionActualMeeting.participantAccess enforcement.
 *
 * DISCLAIMER: Offline mocked persistence, mocked auth, mocked fetch, and in-process
 * HS256 JWT signing ONLY. Does NOT prove live PostgreSQL RLS/grants, live Supabase
 * catalog state, or live LiveKit server verification.
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');
const React = require('react');
const ReactDOMServer = require('react-dom/server');

const ROOT = process.cwd();
let passed = 0;
let failed = 0;
const failures = [];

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

function makeNextServerMock() {
  return {
    NextResponse: {
      json: (body, init) => ({
        status: (init && init.status) || 200,
        headers: (init && init.headers) || {},
        body,
      }),
    },
    NextRequest: class NextRequest {},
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
      return makeNextServerMock();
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

const LK_URL = 'wss://livekit-auth38.clasptek.local';
const LK_KEY = 'API_AUTH38_KEY';
const LK_SECRET = 'SECRET_AUTH38_SIGNING_KEY_DO_NOT_LEAK_751';
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

function createF7501Harness({
  meetings = [],
  personnel = [],
  cohorts = [],
  sessionRef = { current: null },
  rateAllowed = true,
} = {}) {
  const meetingRows = meetings.map((m) => ({ ...m }));
  const guestRows = [];
  let insertCalls = 0;
  let tokenMintCalls = 0;
  let participantRegCalls = 0;
  let meetingUpdateCalls = 0;

  const sfuMod = loadTsModule('lib/meetings/sfu.ts', {});
  const realSfu = new sfuMod.LiveKitService({ url: LK_URL, apiKey: LK_KEY, apiSecret: LK_SECRET });
  const sfuWrapper = {
    generateParticipantToken: async (params) => {
      tokenMintCalls++;
      return realSfu.generateParticipantToken(params);
    },
  };

  const makeSupabase = () => ({
    from: (table) => {
      if (table === 'meetings') {
        return {
          select: (cols) => {
            const filters = {};
            let requireNotDeleted = false;
            const selectedCols = String(cols || '')
              .split(',')
              .map((c) => c.trim())
              .filter(Boolean);
            const chain = {
              eq: (col, val) => {
                filters[col] = val;
                return chain;
              },
              is: (col, val) => {
                if (col === 'deleted_at' && val === null) requireNotDeleted = true;
                return chain;
              },
              maybeSingle: async () => {
                const hit = meetingRows.find((row) => {
                  if (requireNotDeleted && row.deleted_at) return false;
                  return Object.entries(filters).every(([k, v]) => row[k] === v);
                });
                if (!hit) return { data: null, error: null };
                const projected = {};
                for (const c of selectedCols) {
                  if (Object.prototype.hasOwnProperty.call(hit, c)) {
                    projected[c] = hit[c];
                  }
                }
                return { data: projected, error: null };
              },
            };
            return chain;
          },
          update: () => {
            meetingUpdateCalls++;
            return { eq: () => ({ eq: async () => ({ data: null, error: null }) }) };
          },
        };
      }
      if (table === 'meeting_guest_requests') {
        return {
          insert: (row) => ({
            select: () => ({
              single: async () => {
                insertCalls++;
                guestRows.push({
                  ...row,
                  livekit_token: null,
                  livekit_server_url: null,
                  decided_at: null,
                  decided_by: null,
                });
                return { data: { id: row.id }, error: null };
              },
            }),
          }),
          select: (cols) => {
            const filters = {};
            const chain = {
              eq: (k, v) => {
                filters[k] = v;
                return chain;
              },
              order: async () => {
                const matched = guestRows.filter((r) => Object.entries(filters).every(([k, v]) => r[k] === v));
                const colList = String(cols || '')
                  .split(',')
                  .map((x) => x.trim())
                  .filter(Boolean);
                return {
                  data: matched.map((r) => {
                    const out = {};
                    for (const col of colList) out[col] = r[col];
                    return out;
                  }),
                  error: null,
                };
              },
              maybeSingle: async () => {
                const hit = guestRows.find((r) => Object.entries(filters).every(([k, v]) => r[k] === v));
                return { data: hit ? { ...hit } : null, error: null };
              },
            };
            return chain;
          },
          update: (patch) => {
            const filters = {};
            const chain = {
              eq: (k, v) => {
                filters[k] = v;
                return chain;
              },
              select: () => ({
                maybeSingle: async () => {
                  const idx = guestRows.findIndex((r) => Object.entries(filters).every(([k, v]) => r[k] === v));
                  if (idx === -1) return { data: null, error: null };
                  guestRows[idx] = { ...guestRows[idx], ...patch };
                  return { data: { id: guestRows[idx].id, status: guestRows[idx].status }, error: null };
                },
              }),
            };
            return chain;
          },
        };
      }
      if (table === 'personnel') {
        const filters = {};
        const chain = {
          select: () => chain,
          eq: (k, v) => {
            filters[k] = v;
            return chain;
          },
          maybeSingle: async () => ({
            data: personnel.find((p) => Object.entries(filters).every(([k, v]) => p[k] === v)) || null,
            error: null,
          }),
        };
        return chain;
      }
      if (table === 'cohorts') {
        const filters = {};
        const chain = {
          select: () => chain,
          eq: (k, v) => {
            filters[k] = v;
            return chain;
          },
          maybeSingle: async () => ({
            data: cohorts.find((c) => Object.entries(filters).every(([k, v]) => c[k] === v)) || null,
            error: null,
          }),
        };
        return chain;
      }
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      };
    },
  });

  const getMeetingById = async (identifier) => {
    const hit = meetingRows.find((m) => !m.deleted_at && (m.id === identifier || m.public_id === identifier));
    if (!hit) return { data: null, error: null };
    return {
      data: {
        id: hit.id,
        tenantId: hit.tenant_id,
        publicId: hit.public_id,
        title: hit.title,
        participantAccess: hit.participant_access,
        facilitatorId: hit.facilitator_id || null,
        cohortId: hit.cohort_id || null,
        sfuProvider: String(hit.provider || 'livekit').toLowerCase(),
        status: hit.status,
        deletedAt: hit.deleted_at || null,
      },
      error: null,
    };
  };

  const authMock = {
    getAuthoritativeSession: async () => sessionRef.current,
    requireAuth: async (_req, opts = {}) => {
      const s = sessionRef.current;
      if (!s || !s.user) return { errorResponse: { status: 401, body: { error: 'Unauthorized' } } };
      if (opts.allowedRoles && !opts.allowedRoles.includes(s.role)) {
        return { errorResponse: { status: 403, body: { error: 'Forbidden' } } };
      }
      return { session: s };
    },
  };

  const rateLimitMock = {
    getClientIp: () => '203.0.113.10',
    checkRateLimit: () => ({ allowed: rateAllowed, retryAfterSeconds: rateAllowed ? 0 : 30 }),
  };

  const apiErrorMock = {
    apiErrorResponse: (_err, status = 500, message = 'Internal error') => ({
      status,
      body: { error: 'INTERNAL_ERROR', message },
    }),
  };

  const recordingServiceMock = {
    registerMeetingParticipant: async () => {
      participantRegCalls++;
      return { canPublish: true, requiresConsent: false };
    },
  };

  const realGuestSvc = loadTsModule('lib/meetings/guest-requests.ts', {
    '@/lib/supabase/server': {
      createServerClient: async () => makeSupabase(),
      createSupabaseServiceClient: () => makeSupabase(),
    },
    '@/lib/meetings/sfu': { getSFUService: () => sfuWrapper },
  });

  const sharedMocks = {
    '@/lib/auth/server': authMock,
    '@/lib/supabase/server': {
      createServerClient: async () => makeSupabase(),
      createSupabaseServiceClient: () => makeSupabase(),
    },
    '@/lib/meetings/queries': { getMeetingById },
    '@/lib/meetings/guest-requests': realGuestSvc,
    '@/lib/meetings/recording-service': recordingServiceMock,
    '@/lib/utils/rate-limit': rateLimitMock,
    '@/lib/utils/api-error': apiErrorMock,
  };

  const requestRoute = loadTsModule('app/api/meetings/guest/request/route.ts', sharedMocks);
  const decisionRoute = loadTsModule('app/api/meetings/guest/decision/route.ts', sharedMocks);
  const requestsRoute = loadTsModule('app/api/meetings/guest/requests/route.ts', sharedMocks);
  const statusRoute = loadTsModule('app/api/meetings/guest/status/route.ts', sharedMocks);

  async function callDecisionRoute(reqBody) {
    const origLoad = Module._load;
    Module._load = function patchedDynamic(req) {
      if (req === '@/lib/meetings/queries') return { getMeetingById };
      return origLoad.apply(this, arguments);
    };
    try {
      return await decisionRoute.POST({ json: async () => reqBody });
    } finally {
      Module._load = origLoad;
    }
  }

  return {
    meetingRows,
    guestRows,
    requestRoute,
    decisionRoute,
    requestsRoute,
    statusRoute,
    callDecisionRoute,
    stats: () => ({ insertCalls, tokenMintCalls, participantRegCalls, meetingUpdateCalls }),
  };
}

function createMeetLandingClientRunner(props) {
  const states = [];
  const refs = [];
  let stateIdx = 0;
  let refIdx = 0;
  let latestTree = null;

  const reactShim = {
    ...React,
    default: React,
    useState: (init) => {
      const idx = stateIdx++;
      if (states.length <= idx) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = (val) => {
        states[idx] = typeof val === 'function' ? val(states[idx]) : val;
        rerender();
      };
      return [states[idx], setState];
    },
    useRef: (init) => {
      const idx = refIdx++;
      if (refs.length <= idx) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useEffect: () => {},
  };

  const mod = loadTsModule('app/meet/[id]/MeetLandingClient.tsx', {
    react: reactShim,
    '@/components/meetings/LiveMeetingRoom': { LiveMeetingRoom: () => null },
  });

  function rerender() {
    stateIdx = 0;
    refIdx = 0;
    latestTree = mod.MeetLandingClient(props);
    return latestTree;
  }

  rerender();

  function walk(node, pred, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const c of node) walk(c, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.props && node.props.children !== undefined) walk(node.props.children, pred, out);
    return out;
  }

  const ssrHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(mod.MeetLandingClient, props));

  return {
    ssrHtml,
    getTree: () => latestTree,
    findForms: () => walk(latestTree, (el) => el.type === 'form'),
    findInputs: () => walk(latestTree, (el) => el.type === 'input'),
    findLinks: () => walk(latestTree, (el) => el.type === 'a'),
  };
}

async function run() {
  console.log('========================================================================');
  console.log(' CLASPTEK PHASE 2B.6.77 (AUTH-38) — F-75-01 GUEST REQUEST AUTHZ SUITE');
  console.log('========================================================================');

  const UUID_PUB_SCHED = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const UUID_COHORT = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

  const baseMeetings = [
    { id: UUID_PUB_SCHED, public_id: 'pub-scheduled', tenant_id: TENANT_A, title: 'Public Scheduled', status: 'SCHEDULED', provider: 'LIVEKIT', participant_access: 'PUBLIC_TOKEN', facilitator_id: 'pers_fac_1', cohort_id: 'coh_1', deleted_at: null },
    { id: 'mtg_pub_live', public_id: 'pub-live', tenant_id: TENANT_A, title: 'Public Live', status: 'LIVE', provider: 'LIVEKIT', participant_access: 'PUBLIC_TOKEN', facilitator_id: 'pers_fac_1', cohort_id: 'coh_1', deleted_at: null },
    { id: UUID_COHORT, public_id: 'cohort-only-1', tenant_id: TENANT_A, title: 'Cohort Private', status: 'LIVE', provider: 'LIVEKIT', participant_access: 'COHORT_ONLY', deleted_at: null },
    { id: 'mtg_all_stu', public_id: 'all-students-1', tenant_id: TENANT_A, title: 'All Students Townhall', status: 'LIVE', provider: 'LIVEKIT', participant_access: 'ALL_STUDENTS', deleted_at: null },
    { id: 'mtg_null_access', public_id: 'null-access-1', tenant_id: TENANT_A, title: 'Null Access', status: 'LIVE', provider: 'LIVEKIT', participant_access: null, deleted_at: null },
    { id: 'mtg_undef_access', public_id: 'undef-access-1', tenant_id: TENANT_A, title: 'Undef Access', status: 'LIVE', provider: 'LIVEKIT', deleted_at: null },
    { id: 'mtg_unknown_access', public_id: 'unknown-access-1', tenant_id: TENANT_A, title: 'Unknown Access', status: 'LIVE', provider: 'LIVEKIT', participant_access: 'public_token', deleted_at: null },
    { id: 'mtg_completed', public_id: 'pub-completed', tenant_id: TENANT_A, title: 'Public Completed', status: 'COMPLETED', provider: 'LIVEKIT', participant_access: 'PUBLIC_TOKEN', deleted_at: null },
    { id: 'mtg_cancelled', public_id: 'pub-cancelled', tenant_id: TENANT_A, title: 'Public Cancelled', status: 'CANCELLED', provider: 'LIVEKIT', participant_access: 'PUBLIC_TOKEN', deleted_at: null },
    { id: 'mtg_ended', public_id: 'pub-ended', tenant_id: TENANT_A, title: 'Public Legacy Ended', status: 'ENDED', provider: 'LIVEKIT', participant_access: 'PUBLIC_TOKEN', deleted_at: null },
    { id: 'mtg_null_status', public_id: 'pub-null-status', tenant_id: TENANT_A, title: 'Public Null Status', status: null, provider: 'LIVEKIT', participant_access: 'PUBLIC_TOKEN', deleted_at: null },
    { id: 'mtg_unknown_status', public_id: 'pub-unknown-status', tenant_id: TENANT_A, title: 'Public Unknown Status', status: 'DRAFT', provider: 'LIVEKIT', participant_access: 'PUBLIC_TOKEN', deleted_at: null },
    { id: 'mtg_deleted', public_id: 'pub-deleted', tenant_id: TENANT_A, title: 'Public Soft Deleted', status: 'LIVE', provider: 'LIVEKIT', participant_access: 'PUBLIC_TOKEN', deleted_at: '2026-10-15T00:00:00Z' },
    { id: 'mtg_ten_b', public_id: 'pub-tenant-b', tenant_id: TENANT_B, title: 'Tenant B Public', status: 'LIVE', provider: 'LIVEKIT', participant_access: 'PUBLIC_TOKEN', facilitator_id: 'pers_fac_b', deleted_at: null },
  ];

  // ---------------------------------------------------------------------------
  // A. ACCESS-MODE TESTS (T01 - T07)
  // ---------------------------------------------------------------------------
  console.log('\n[1] Access-Mode Enforcement (T01 - T07)');
  {
    const h = createF7501Harness({ meetings: baseMeetings });

    // T01: PUBLIC_TOKEN eligible
    const r01 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'pub-live', guestName: 'Valid Guest', guestEmail: 'valid@partner.org' }),
    });
    assert(
      'T01-ACCESS-PUBLIC-TOKEN-ALLOWED',
      'PUBLIC_TOKEN eligible LiveKit meeting accepts guest request and returns PENDING + requestToken',
      r01.status === 200 && r01.body.success === true && r01.body.status === 'PENDING' && h.stats().insertCalls === 1,
      `status=${r01.status} err=${r01.body?.error}`
    );

    const beforeBad = h.stats();

    // T02: COHORT_ONLY rejected (both by publicId and by UUID!)
    const r02a = await h.requestRoute.POST({
      json: async () => ({ publicId: 'cohort-only-1', guestName: 'Guest', guestEmail: 'g@x.org' }),
    });
    const r02b = await h.requestRoute.POST({
      json: async () => ({ meetingId: UUID_COHORT, guestName: 'Guest', guestEmail: 'g@x.org' }),
    });
    assert(
      'T02-ACCESS-COHORT-ONLY-REJECTED',
      'COHORT_ONLY meeting rejected (403 GUEST_ACCESS_DISABLED) via both publicId and UUID lookup with 0 inserts',
      r02a.status === 403 &&
        r02a.body.error === 'GUEST_ACCESS_DISABLED' &&
        r02b.status === 403 &&
        r02b.body.error === 'GUEST_ACCESS_DISABLED' &&
        h.stats().insertCalls === beforeBad.insertCalls
    );

    // T03: ALL_STUDENTS rejected
    const r03 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'all-students-1', guestName: 'Guest', guestEmail: 'g@x.org' }),
    });
    assert(
      'T03-ACCESS-ALL-STUDENTS-REJECTED',
      'ALL_STUDENTS meeting rejected (403 GUEST_ACCESS_DISABLED) with 0 inserts',
      r03.status === 403 && r03.body.error === 'GUEST_ACCESS_DISABLED' && h.stats().insertCalls === beforeBad.insertCalls
    );

    // T04: NULL participant_access rejected
    const r04 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'null-access-1', guestName: 'Guest', guestEmail: 'g@x.org' }),
    });
    assert(
      'T04-ACCESS-NULL-REJECTED',
      'NULL participant_access fails closed (403 GUEST_ACCESS_DISABLED) with 0 inserts',
      r04.status === 403 && r04.body.error === 'GUEST_ACCESS_DISABLED' && h.stats().insertCalls === beforeBad.insertCalls
    );

    // T05: Undefined/missing participant_access rejected
    const r05 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'undef-access-1', guestName: 'Guest', guestEmail: 'g@x.org' }),
    });
    assert(
      'T05-ACCESS-UNDEFINED-REJECTED',
      'Undefined/missing participant_access fails closed (403 GUEST_ACCESS_DISABLED) with 0 inserts',
      r05.status === 403 && r05.body.error === 'GUEST_ACCESS_DISABLED' && h.stats().insertCalls === beforeBad.insertCalls
    );

    // T06: Unknown / case-mismatched participant_access ('public_token') rejected
    const r06 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'unknown-access-1', guestName: 'Guest', guestEmail: 'g@x.org' }),
    });
    assert(
      'T06-ACCESS-UNKNOWN-REJECTED',
      'Unknown/case-mismatched participant_access fails closed (exact === PUBLIC_TOKEN required) with 0 inserts',
      r06.status === 403 && r06.body.error === 'GUEST_ACCESS_DISABLED' && h.stats().insertCalls === beforeBad.insertCalls
    );

    // T07: Missing meeting rejected
    const r07 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'does-not-exist-999', guestName: 'Guest', guestEmail: 'g@x.org' }),
    });
    assert(
      'T07-MISSING-MEETING-REJECTED',
      'Missing meeting returns 404 MEETING_NOT_FOUND with 0 inserts',
      r07.status === 404 && r07.body.error === 'MEETING_NOT_FOUND' && h.stats().insertCalls === beforeBad.insertCalls
    );
  }

  // ---------------------------------------------------------------------------
  // B. LIFECYCLE TESTS (T08 - T15)
  // ---------------------------------------------------------------------------
  console.log('\n[2] Lifecycle Allowlist Enforcement (T08 - T15)');
  {
    const h = createF7501Harness({ meetings: baseMeetings });

    // T08: SCHEDULED eligible
    const r08 = await h.requestRoute.POST({
      json: async () => ({ meetingId: UUID_PUB_SCHED, guestName: 'Early Guest', guestEmail: 'early@partner.org' }),
    });
    assert(
      'T08-LIFECYCLE-SCHEDULED-ALLOWED',
      'SCHEDULED PUBLIC_TOKEN meeting accepts guest request (also confirms UUID fallback resolution)',
      r08.status === 200 && r08.body.status === 'PENDING' && h.guestRows[0].meeting_public_id === 'pub-scheduled'
    );

    // T09: LIVE eligible
    const r09 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'pub-live', guestName: 'Live Guest', guestEmail: 'live@partner.org' }),
    });
    assert(
      'T09-LIFECYCLE-LIVE-ALLOWED',
      'LIVE PUBLIC_TOKEN meeting accepts guest request',
      r09.status === 200 && r09.body.status === 'PENDING'
    );

    const insertsBeforeClosed = h.stats().insertCalls;

    // T10: COMPLETED rejected
    const r10 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'pub-completed', guestName: 'G', guestEmail: 'g@x.org' }),
    });
    assert(
      'T10-LIFECYCLE-COMPLETED-REJECTED',
      'COMPLETED meeting rejected (400 MEETING_ENDED) with 0 inserts',
      r10.status === 400 && r10.body.error === 'MEETING_ENDED' && h.stats().insertCalls === insertsBeforeClosed
    );

    // T11: CANCELLED rejected
    const r11 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'pub-cancelled', guestName: 'G', guestEmail: 'g@x.org' }),
    });
    assert(
      'T11-LIFECYCLE-CANCELLED-REJECTED',
      'CANCELLED meeting rejected (400 MEETING_CANCELLED) with 0 inserts',
      r11.status === 400 && r11.body.error === 'MEETING_CANCELLED' && h.stats().insertCalls === insertsBeforeClosed
    );

    // T12: Legacy ENDED rejected
    const r12 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'pub-ended', guestName: 'G', guestEmail: 'g@x.org' }),
    });
    assert(
      'T12-LIFECYCLE-LEGACY-ENDED-REJECTED',
      'Legacy ENDED status rejected fail-closed (400 MEETING_ENDED) with 0 inserts',
      r12.status === 400 && r12.body.error === 'MEETING_ENDED' && h.stats().insertCalls === insertsBeforeClosed
    );

    // T13: NULL status rejected
    const r13 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'pub-null-status', guestName: 'G', guestEmail: 'g@x.org' }),
    });
    assert(
      'T13-LIFECYCLE-NULL-STATUS-REJECTED',
      'NULL meeting status fails closed (400 MEETING_NOT_JOINABLE) with 0 inserts',
      r13.status === 400 && r13.body.error === 'MEETING_NOT_JOINABLE' && h.stats().insertCalls === insertsBeforeClosed
    );

    // T14: Unknown status ('DRAFT') rejected
    const r14 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'pub-unknown-status', guestName: 'G', guestEmail: 'g@x.org' }),
    });
    assert(
      'T14-LIFECYCLE-UNKNOWN-STATUS-REJECTED',
      'Unknown meeting status fails closed (400 MEETING_NOT_JOINABLE) with 0 inserts',
      r14.status === 400 && r14.body.error === 'MEETING_NOT_JOINABLE' && h.stats().insertCalls === insertsBeforeClosed
    );

    // T15: Soft-deleted meeting rejected
    const r15 = await h.requestRoute.POST({
      json: async () => ({ publicId: 'pub-deleted', guestName: 'G', guestEmail: 'g@x.org' }),
    });
    assert(
      'T15-SOFT-DELETED-REJECTED',
      'Soft-deleted meeting (deleted_at IS NOT NULL) rejected (404 MEETING_NOT_FOUND) with 0 inserts',
      r15.status === 404 && r15.body.error === 'MEETING_NOT_FOUND' && h.stats().insertCalls === insertsBeforeClosed
    );
  }

  // ---------------------------------------------------------------------------
  // C. AUTHORIZATION, INTEGRITY & ZERO SIDE-EFFECTS TESTS (T16 - T24)
  // ---------------------------------------------------------------------------
  console.log('\n[3] Authorization, Identity Integrity & Approval Flow (T16 - T24)');
  {
    const sessionRef = { current: null };
    const h = createF7501Harness({
      meetings: baseMeetings,
      personnel: [{ id: 'pers_fac_1', user_id: 'uid_fac_1', tenant_id: TENANT_A, employment_status: 'active' }],
      cohorts: [{ id: 'coh_1', lead_facilitator_id: 'pers_fac_1', tenant_id: TENANT_A }],
      sessionRef,
    });

    // T16: Client-supplied participant_access cannot override DB COHORT_ONLY
    const r16 = await h.requestRoute.POST({
      json: async () => ({
        publicId: 'cohort-only-1',
        participant_access: 'PUBLIC_TOKEN',
        participantAccess: 'PUBLIC_TOKEN',
        guestName: 'Spoofer',
        guestEmail: 'spoof@x.org',
      }),
    });
    assert(
      'T16-CLIENT-ACCESS-SPOOF-IGNORED',
      'Client-supplied participant_access=PUBLIC_TOKEN cannot override authoritative DB COHORT_ONLY',
      r16.status === 403 && r16.body.error === 'GUEST_ACCESS_DISABLED' && h.stats().insertCalls === 0
    );

    // T17: Client-supplied tenantId cannot override authoritative tenant resolution
    const r17 = await h.requestRoute.POST({
      json: async () => ({
        publicId: 'pub-live',
        tenantId: TENANT_B,
        tenant_id: TENANT_B,
        guestName: 'Tenant Spoof Guest',
        guestEmail: 'tspoof@x.org',
      }),
    });
    assert(
      'T17-CLIENT-TENANT-SPOOF-IGNORED',
      'Client-supplied tenantId cannot override authoritative meeting.tenant_id (row persisted under TENANT_A)',
      r17.status === 200 && h.guestRows.length === 1 && h.guestRows[0].tenant_id === TENANT_A
    );

    // T18: Client-supplied meetingId cannot redirect a publicId request to another meeting
    const r18 = await h.requestRoute.POST({
      json: async () => ({
        publicId: 'pub-live',
        meetingId: 'mtg_ten_b',
        guestName: 'Redirect Probe',
        guestEmail: 'redir@x.org',
      }),
    });
    assert(
      'T18-CLIENT-MEETING-REDIRECT-BLOCKED',
      'Request resolved via publicId binds strictly to authoritative meeting.id & meeting.public_id (ignores conflicting meetingId)',
      r18.status === 200 &&
        h.guestRows[1].meeting_id === 'mtg_pub_live' &&
        h.guestRows[1].meeting_public_id === 'pub-live' &&
        h.guestRows[1].tenant_id === TENANT_A
    );

    // T19 / T20 / T21: Invalid requests cause ZERO DB inserts, ZERO LiveKit token minting, ZERO participant registration, ZERO meeting status updates
    const hZero = createF7501Harness({ meetings: baseMeetings });
    for (const badPub of ['cohort-only-1', 'all-students-1', 'null-access-1', 'pub-ended', 'pub-deleted']) {
      await hZero.requestRoute.POST({ json: async () => ({ publicId: badPub, guestName: 'Bad', guestEmail: 'b@x.org' }) });
    }
    const zStats = hZero.stats();
    assert(
      'T19-INVALID-NO-DB-INSERT',
      'Invalid guest requests perform 0 meeting_guest_requests DB inserts',
      zStats.insertCalls === 0 && hZero.guestRows.length === 0,
      JSON.stringify(zStats)
    );
    assert(
      'T20-INVALID-NO-TOKEN-OR-PARTICIPANT',
      'Invalid guest requests perform 0 LiveKit token generations and 0 participant registrations',
      zStats.tokenMintCalls === 0 && zStats.participantRegCalls === 0,
      JSON.stringify(zStats)
    );
    assert(
      'T21-INVALID-NO-MEETING-MUTATION',
      'Invalid guest requests perform 0 meeting status/record updates',
      zStats.meetingUpdateCalls === 0,
      JSON.stringify(zStats)
    );

    // T22: Existing valid approval workflow remains intact AND downgraded meeting blocks APPROVE while allowing REJECT
    sessionRef.current = { user: { id: 'uid_fac_1' }, role: 'Facilitator', tenantId: TENANT_A };
    const req1 = h.guestRows[0];
    const decOk = await h.callDecisionRoute({
      requestId: req1.id,
      decision: 'APPROVE',
      publicId: 'pub-live',
    });
    const statusAfterApprove = await h.statusRoute.GET({
      url: `http://localhost/api/meetings/guest/status?requestId=${req1.id}&requestToken=${req1.request_token}`,
    });

    // Now downgrade pub-live to COHORT_ONLY and verify req2 (still PENDING) CANNOT be APPROVED, but CAN be REJECTED
    const pubLiveRow = h.meetingRows.find((m) => m.public_id === 'pub-live');
    pubLiveRow.participant_access = 'COHORT_ONLY';
    const req2 = h.guestRows[1];
    const tokenCallsBeforeDowngrade = h.stats().tokenMintCalls;
    const decDowngradedApprove = await h.callDecisionRoute({
      requestId: req2.id,
      decision: 'APPROVE',
      publicId: 'pub-live',
    });
    const decDowngradedReject = await h.callDecisionRoute({
      requestId: req2.id,
      decision: 'REJECT',
      publicId: 'pub-live',
    });

    assert(
      'T22-VALID-APPROVAL-INTACT-AND-DOWNGRADE-DEFENSE',
      'Valid PUBLIC_TOKEN approval issues GUEST LiveKit token as before; downgraded COHORT_ONLY meeting blocks APPROVE (403 GUEST_ACCESS_DISABLED, 0 tokens) while allowing REJECT',
      decOk.status === 200 &&
        decOk.body.status === 'APPROVED' &&
        statusAfterApprove.status === 200 &&
        statusAfterApprove.body.status === 'APPROVED' &&
        Boolean(statusAfterApprove.body.token) &&
        decDowngradedApprove.status === 403 &&
        decDowngradedApprove.body.error === 'GUEST_ACCESS_DISABLED' &&
        h.stats().tokenMintCalls === tokenCallsBeforeDowngrade &&
        decDowngradedReject.status === 200 &&
        decDowngradedReject.body.status === 'REJECTED',
      `ok=${decOk.status} downApp=${decDowngradedApprove.status}/${decDowngradedApprove.body?.error} downRej=${decDowngradedReject.status}`
    );

    // T23: Rate limiting and input validation remain intact
    const hRate = createF7501Harness({ meetings: baseMeetings, rateAllowed: false });
    const rRate = await hRate.requestRoute.POST({
      json: async () => ({ publicId: 'pub-live', guestName: 'G', guestEmail: 'g@x.org' }),
    });
    const rBadInput = await h.requestRoute.POST({
      json: async () => ({ publicId: 'pub-live', guestName: '', guestEmail: 'invalid' }),
    });
    assert(
      'T23-RATELIMIT-AND-VALIDATION-INTACT',
      'Rate limit (429 + Retry-After) and input validation (400) remain intact',
      rRate.status === 429 && rRate.headers['Retry-After'] === '30' && rBadInput.status === 400
    );

    // T24: Existing tenant isolation remains intact (Tenant B Super Admin cannot list/decide Tenant A request)
    sessionRef.current = { user: { id: 'uid_sa_b' }, role: 'Super Admin', tenantId: TENANT_B };
    const rCrossList = await h.requestsRoute.GET({ url: 'http://localhost/api/meetings/guest/requests?publicId=pub-live' });
    const rCrossDec = await h.callDecisionRoute({ requestId: req1.id, decision: 'REVOKE', publicId: 'pub-live' });
    assert(
      'T24-TENANT-ISOLATION-INTACT',
      'Cross-tenant Super Admin receives 404 MEETING_NOT_FOUND on Tenant A guest requests & decision routes',
      rCrossList.status === 404 && rCrossDec.status === 404
    );
  }

  // ---------------------------------------------------------------------------
  // D. CLIENT COMPONENT TESTS (T25 - T27) — REAL MeetLandingClient.tsx
  // ---------------------------------------------------------------------------
  console.log('\n[4] Client Guest Form Visibility & Submission Guard (T25 - T27)');
  {
    const baseClientMeeting = {
      publicId: 'pub-live',
      title: 'Enterprise Classroom',
      status: 'LIVE',
      provider: 'livekit',
      scheduledStart: '2026-12-01T10:00:00Z',
      scheduledEnd: '2026-12-01T11:00:00Z',
    };

    // T25: Guest form rendered ONLY for eligible PUBLIC_TOKEN LiveKit meeting
    const rPublic = createMeetLandingClientRunner({
      meeting: { ...baseClientMeeting, participantAccess: 'PUBLIC_TOKEN' },
      currentUser: null,
    });
    const rCohort = createMeetLandingClientRunner({
      meeting: { ...baseClientMeeting, participantAccess: 'COHORT_ONLY' },
      currentUser: null,
    });
    const rAllStu = createMeetLandingClientRunner({
      meeting: { ...baseClientMeeting, participantAccess: 'ALL_STUDENTS' },
      currentUser: null,
    });
    const rMissing = createMeetLandingClientRunner({
      meeting: { ...baseClientMeeting }, // participantAccess undefined
      currentUser: null,
    });
    const rUnknown = createMeetLandingClientRunner({
      meeting: { ...baseClientMeeting, participantAccess: 'UNSUPPORTED_MODE' },
      currentUser: null,
    });
    const rGoogleMeet = createMeetLandingClientRunner({
      meeting: { ...baseClientMeeting, provider: 'google_meet', participantAccess: 'PUBLIC_TOKEN' },
      currentUser: null,
    });

    assert(
      'T25-CLIENT-FORM-VISIBLE-ONLY-FOR-PUBLIC-TOKEN',
      'MeetLandingClient renders guest form ONLY for eligible PUBLIC_TOKEN LiveKit meetings; hides form for COHORT_ONLY, ALL_STUDENTS, missing, unknown, and google_meet',
      rPublic.findForms().length === 1 &&
        rPublic.ssrHtml.includes('Request Entry to Classroom') &&
        rCohort.findForms().length === 0 &&
        !rCohort.ssrHtml.includes('Request Entry to Classroom') &&
        rCohort.ssrHtml.includes('Sign In to Join Classroom') &&
        rAllStu.findForms().length === 0 &&
        rMissing.findForms().length === 0 &&
        rUnknown.findForms().length === 0 &&
        rGoogleMeet.findForms().length === 0 &&
        !rGoogleMeet.ssrHtml.includes('Request guest admission below'),
      `pub=${rPublic.findForms().length} coh=${rCohort.findForms().length} all=${rAllStu.findForms().length} miss=${rMissing.findForms().length} unk=${rUnknown.findForms().length} gm=${rGoogleMeet.findForms().length}`
    );

    // T26: Guest form is NOT submitted for unsupported/missing access configuration (and Google Meet / ENDED)
    const rEnded = createMeetLandingClientRunner({
      meeting: { ...baseClientMeeting, status: 'ENDED', participantAccess: 'PUBLIC_TOKEN' },
      currentUser: null,
    });
    const rBlankPubId = createMeetLandingClientRunner({
      meeting: { ...baseClientMeeting, publicId: '', participantAccess: 'PUBLIC_TOKEN' },
      currentUser: null,
    });
    assert(
      'T26-CLIENT-NO-SUBMISSION-WHEN-INVALID-OR-ENDED',
      'MeetLandingClient suppresses guest submission for ENDED status or missing publicId',
      rEnded.findForms().length === 0 &&
        rEnded.ssrHtml.includes('This Meeting Has Ended') &&
        rBlankPubId.findForms().length === 0
    );

    // T27: Existing public meeting submission UX preserved end-to-end (interactive submit calls /api/meetings/guest/request)
    let fetchCalls = 0;
    let lastFetchUrl = '';
    let lastFetchBody = null;
    const origFetch = global.fetch;
    global.fetch = async (url, init) => {
      fetchCalls++;
      lastFetchUrl = String(url);
      lastFetchBody = init && init.body ? JSON.parse(init.body) : null;
      return {
        ok: true,
        json: async () => ({
          success: true,
          requestId: 'greq_ui_test_1',
          requestToken: 'a'.repeat(64),
          status: 'PENDING',
        }),
      };
    };

    try {
      const uiPub = createMeetLandingClientRunner({
        meeting: { ...baseClientMeeting, status: 'SCHEDULED', participantAccess: 'PUBLIC_TOKEN' },
        currentUser: null,
      });
      const inputs = uiPub.findInputs();
      // Fill name (0) and email (1)
      inputs[0].props.onChange({ target: { value: 'Public Speaker' } });
      inputs[1].props.onChange({ target: { value: 'speaker@partner.org' } });
      const form = uiPub.findForms()[0];
      await form.props.onSubmit({ preventDefault: () => {} });
    } finally {
      global.fetch = origFetch;
    }

    assert(
      'T27-CLIENT-PUBLIC-SUBMISSION-PRESERVED',
      'Eligible SCHEDULED PUBLIC_TOKEN meeting submits cleanly to /api/meetings/guest/request with guestName/guestEmail/publicId',
      fetchCalls === 1 &&
        lastFetchUrl === '/api/meetings/guest/request' &&
        lastFetchBody &&
        lastFetchBody.publicId === 'pub-live' &&
        lastFetchBody.guestName === 'Public Speaker' &&
        lastFetchBody.guestEmail === 'speaker@partner.org',
      `fetchCalls=${fetchCalls} url=${lastFetchUrl}`
    );
  }

  console.log('\n========================================================================');
  console.log(` PHASE 2B.6.77 (AUTH-38 / F-75-01) RESULT: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log(' DISCLAIMER: Offline mocked persistence, mocked auth, mocked fetch & in-process JWT signing ONLY.');
  console.log(' Does NOT prove live PostgreSQL RLS/grants, live Supabase catalog, or live LiveKit server.');
  console.log('========================================================================');

  if (failed > 0) {
    console.log('\nFAILURES:');
    for (const f of failures) console.log(` - ${f.id}: ${f.msg}`);
    process.exit(1);
  }
  process.exit(0);
}

run().catch((err) => {
  console.error('Unhandled test error:', err);
  process.exit(1);
});
