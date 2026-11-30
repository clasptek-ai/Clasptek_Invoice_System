'use strict';

/**
 * scripts/test_phase2b660_auth21_guest_route_and_ui_integration.js
 * Offline integration test suite for CLASPTEK Phase 2B.6.60 (AUTH-21 / F-59-01):
 * - Part A: Executes the ACTUAL exported Next.js HTTP route handlers under app/api/meetings/guest/**
 *   wired to REAL lib/meetings/guest-requests.ts, REAL lib/meetings/guest-decision-core.ts,
 *   and REAL lib/meetings/sfu.ts LiveKitService HS256 JWT signing:
 *     1. POST app/api/meetings/guest/request/route.ts
 *     2. GET  app/api/meetings/guest/requests/route.ts
 *     3. POST app/api/meetings/guest/decision/route.ts
 *     4. GET  app/api/meetings/guest/status/route.ts
 * - Part B: Renders and interacts with the ACTUAL components/meetings/ShareMeetingModal.tsx
 *   wired to REAL lib/meetings/google-meet-url.ts using BOTH:
 *     1. Real React 19 ReactDOMServer.renderToStaticMarkup()
 *     2. Real stateful interactive React hook driver exercising actual component event handlers
 *        (handleCopyLink, handleCopyFullText, handleOpenWhatsApp, handleSendEmailServer, tabs, Escape).
 *
 * DISCLAIMER: Offline mocked persistence, mocked auth, mocked browser APIs, and in-process JWT signing ONLY.
 * Does NOT prove live PostgreSQL RLS/RPCs, live LiveKit server validation, live Google/Resend APIs,
 * or real browser DOM layout. Zero production files modified.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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

function decodeAndVerifyHs256Jwt(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { validSig: false, header: null, payload: null };
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${parts[0]}.${parts[1]}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  const pad = (s) => {
    const b = s.replace(/-/g, '+').replace(/_/g, '/');
    return b + '='.repeat((4 - (b.length % 4)) % 4);
  };
  return {
    validSig: parts[2] === expectedSig,
    header: JSON.parse(Buffer.from(pad(parts[0]), 'base64').toString('utf8')),
    payload: JSON.parse(Buffer.from(pad(parts[1]), 'base64').toString('utf8')),
  };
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

// =============================================================================
// PART A — GUEST HTTP ROUTE INTEGRATION HARNESS (REAL ROUTES + REAL SERVICES + REAL JWT)
// =============================================================================

const LK_URL = 'wss://livekit-auth21.clasptek.local';
const LK_KEY = 'API_AUTH21_KEY';
const LK_SECRET = 'SECRET_AUTH21_SIGNING_KEY_DO_NOT_LEAK_999';

function createGuestRoutesHarness({
  meetings = {},
  personnel = [],
  cohorts = [],
  sessionRef = { current: null },
  failInsert = false,
  throwInsert = false,
  failList = false,
  failStatusRead = false,
  failTokenSign = false,
  rateAllowed = true,
} = {}) {
  const guestRows = [];
  let createCalls = 0;
  let lastListSelect = '';

  const sfuMod = loadTsModule('lib/meetings/sfu.ts', {});
  const realSfu = new sfuMod.LiveKitService({ url: LK_URL, apiKey: LK_KEY, apiSecret: LK_SECRET });

  const sfuWrapper = {
    generateParticipantToken: async (params) => {
      if (failTokenSign) {
        throw new Error(`LIVEKIT_SIGNING_DOWN:${LK_SECRET}`);
      }
      return realSfu.generateParticipantToken(params);
    },
  };

  const makeSupabase = () => ({
    from: (table) => {
      if (table === 'personnel') {
        const filters = {};
        const c = {
          select: () => c,
          eq: (k, v) => {
            filters[k] = v;
            return c;
          },
          maybeSingle: async () => ({
            data: personnel.find((p) => Object.entries(filters).every(([k, v]) => p[k] === v)) || null,
            error: null,
          }),
        };
        return c;
      }
      if (table === 'cohorts') {
        const filters = {};
        const c = {
          select: () => c,
          eq: (k, v) => {
            filters[k] = v;
            return c;
          },
          maybeSingle: async () => ({
            data: cohorts.find((co) => Object.entries(filters).every(([k, v]) => co[k] === v)) || null,
            error: null,
          }),
        };
        return c;
      }
      if (table === 'meeting_guest_requests') {
        return {
          insert: (row) => ({
            select: () => ({
              single: async () => {
                createCalls++;
                if (throwInsert) throw new Error(`PG_SOCKET_CRASH:${LK_SECRET}`);
                if (failInsert) return { data: null, error: { message: 'insert_failed_pg' } };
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
            const c = {
              eq: (k, v) => {
                filters[k] = v;
                return c;
              },
              order: async () => {
                lastListSelect = String(cols || '');
                if (failList) return { data: null, error: { message: 'pg_list_error' } };
                const matched = guestRows.filter((r) => Object.entries(filters).every(([k, v]) => r[k] === v));
                const colList = lastListSelect.split(',').map((x) => x.trim()).filter(Boolean);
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
                if (failStatusRead) return { data: null, error: { message: 'pg_read_timeout' } };
                const hit = guestRows.find((r) => Object.entries(filters).every(([k, v]) => r[k] === v));
                return { data: hit ? { ...hit } : null, error: null };
              },
            };
            return c;
          },
          update: (patch) => {
            const filters = {};
            const c = {
              eq: (k, v) => {
                filters[k] = v;
                return c;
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
            return c;
          },
        };
      }
      if (table === 'meetings') {
        return {
          select: () => {
            const filters = {};
            let requireNotDeleted = false;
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
                const found = Object.values(meetings).find((m) => {
                  if (requireNotDeleted && m.deletedAt) return false;
                  if (filters.public_id !== undefined && m.publicId !== filters.public_id) return false;
                  if (filters.id !== undefined && m.id !== filters.id) return false;
                  if (filters.tenant_id !== undefined && m.tenantId !== filters.tenant_id) return false;
                  return true;
                });
                if (!found) return { data: null, error: null };
                return {
                  data: {
                    id: found.id,
                    public_id: found.publicId,
                    tenant_id: found.tenantId,
                    title: found.title,
                    status: found.status,
                    provider: found.sfuProvider,
                    participant_access: found.participantAccess,
                    facilitator_id: found.facilitatorId || null,
                    cohort_id: found.cohortId || null,
                    deleted_at: found.deletedAt || null,
                  },
                  error: null,
                };
              },
            };
            return chain;
          },
        };
      }
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      };
    },
  });

  const getMeetingById = async (identifier) => {
    const found = Object.values(meetings).find((m) => m.id === identifier || m.publicId === identifier) || null;
    return { data: found ? { ...found } : null, error: null };
  };

  const authMock = {
    getAuthoritativeSession: async () => sessionRef.current,
    requireAuth: async (_req, opts = {}) => {
      const s = sessionRef.current;
      if (!s || !s.user) {
        return { errorResponse: { status: 401, body: { error: 'Unauthorized' } } };
      }
      if (opts.allowedRoles && !opts.allowedRoles.includes(s.role)) {
        return { errorResponse: { status: 403, body: { error: 'Forbidden: Insufficient permissions.' } } };
      }
      return { session: s };
    },
  };

  const rateLimitMock = {
    getClientIp: () => '127.0.0.1',
    checkRateLimit: () => ({ allowed: rateAllowed, retryAfterSeconds: rateAllowed ? 0 : 42 }),
  };

  const apiErrorMock = {
    apiErrorResponse: (_err, status = 500, message = 'Internal error') => ({
      status,
      body: { error: 'INTERNAL_ERROR', message },
    }),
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
    '@/lib/utils/rate-limit': rateLimitMock,
    '@/lib/utils/api-error': apiErrorMock,
  };

  const requestRoute = loadTsModule('app/api/meetings/guest/request/route.ts', sharedMocks);
  const requestsRoute = loadTsModule('app/api/meetings/guest/requests/route.ts', sharedMocks);
  const decisionRoute = loadTsModule('app/api/meetings/guest/decision/route.ts', sharedMocks);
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
    requestRoute,
    requestsRoute,
    decisionRoute,
    statusRoute,
    callDecisionRoute,
    guestRows,
    getCreateCalls: () => createCalls,
    getLastListSelect: () => lastListSelect,
  };
}

// =============================================================================
// PART B — INTERACTIVE REACT HOOK HARNESS FOR REAL ShareMeetingModal.tsx
// =============================================================================

function createInteractiveModalRunner(initialProps) {
  const states = [];
  const effects = [];
  let hookIdx = 0;
  let currentProps = initialProps;
  let latestTree = null;

  const reactShim = {
    ...React,
    default: React,
    useState: (init) => {
      const idx = hookIdx++;
      if (states.length <= idx) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = (val) => {
        states[idx] = typeof val === 'function' ? val(states[idx]) : val;
        rerender();
      };
      return [states[idx], setState];
    },
    useEffect: (fn) => {
      effects.push(fn);
    },
  };

  const modalMod = loadTsModule('components/meetings/ShareMeetingModal.tsx', {
    react: reactShim,
  });

  function rerender() {
    hookIdx = 0;
    effects.length = 0;
    latestTree = modalMod.ShareMeetingModal(currentProps);
    return latestTree;
  }

  function runEffects() {
    const cleanups = [];
    for (const eff of effects) {
      const c = eff();
      if (typeof c === 'function') cleanups.push(c);
    }
    return () => cleanups.forEach((c) => c());
  }

  rerender();

  function walkElements(node, predicate, results = []) {
    if (!node || typeof node !== 'object') return results;
    if (Array.isArray(node)) {
      for (const child of node) walkElements(child, predicate, results);
      return results;
    }
    if (predicate(node)) results.push(node);
    if (node.props && node.props.children !== undefined) {
      walkElements(node.props.children, predicate, results);
    }
    return results;
  }

  function textOf(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (node.props && node.props.children !== undefined) return textOf(node.props.children);
    return '';
  }

  return {
    getTree: () => latestTree,
    rerender,
    runEffects,
    findAll: (pred) => walkElements(latestTree, pred),
    findButton: (substring) =>
      walkElements(latestTree, (el) => el.type === 'button' && textOf(el).includes(substring))[0] || null,
    findForm: () => walkElements(latestTree, (el) => el.type === 'form')[0] || null,
    findInputs: () => walkElements(latestTree, (el) => el.type === 'input'),
    findLinks: () => walkElements(latestTree, (el) => el.type === 'a'),
    textOf: () => textOf(latestTree),
  };
}

async function run() {
  console.log('========================================================================');
  console.log(' CLASPTEK PHASE 2B.6.60 (AUTH-21) — GUEST ROUTES & UI INTEGRATION SUITE');
  console.log('========================================================================');

  const TENANT_A = 'ten_auth21_a';
  const TENANT_B = 'ten_auth21_b';
  const sampleMeetings = {
    lkLive: {
      id: 'mtg_lk_a1',
      publicId: 'mtg-pub-lk-a1',
      tenantId: TENANT_A,
      title: 'LiveKit Architecture Class',
      facilitatorId: 'pers_fac_a1',
      cohortId: 'coh_a1',
      sfuProvider: 'livekit',
      participantAccess: 'PUBLIC_TOKEN',
      status: 'LIVE',
      deletedAt: null,
    },
    lkCompleted: {
      id: 'mtg_lk_done',
      publicId: 'mtg-pub-done',
      tenantId: TENANT_A,
      title: 'Completed Class',
      sfuProvider: 'livekit',
      participantAccess: 'PUBLIC_TOKEN',
      status: 'COMPLETED',
      deletedAt: null,
    },
    lkCancelled: {
      id: 'mtg_lk_cancel',
      publicId: 'mtg-pub-cancel',
      tenantId: TENANT_A,
      title: 'Cancelled Class',
      sfuProvider: 'livekit',
      participantAccess: 'PUBLIC_TOKEN',
      status: 'CANCELLED',
      deletedAt: null,
    },
    lkDeleted: {
      id: 'mtg_lk_del',
      publicId: 'mtg-pub-del',
      tenantId: TENANT_A,
      title: 'Deleted Class',
      sfuProvider: 'livekit',
      participantAccess: 'PUBLIC_TOKEN',
      status: 'SCHEDULED',
      deletedAt: '2026-01-01T00:00:00Z',
    },
    gmMeeting: {
      id: 'mtg_gm_a1',
      publicId: 'mtg-pub-gm-a1',
      tenantId: TENANT_A,
      title: 'Google Meet Seminar',
      sfuProvider: 'google_meet',
      providerRoomUrl: 'https://meet.google.com/abc-defg-hij',
      participantAccess: 'PUBLIC_TOKEN',
      status: 'SCHEDULED',
      deletedAt: null,
    },
    lkTenantB: {
      id: 'mtg_lk_b1',
      publicId: 'mtg-pub-lk-b1',
      tenantId: TENANT_B,
      title: 'Tenant B Meeting',
      facilitatorId: 'pers_fac_b1',
      cohortId: 'coh_b1',
      sfuProvider: 'livekit',
      participantAccess: 'PUBLIC_TOKEN',
      status: 'LIVE',
      deletedAt: null,
    },
  };

  // ---------------------------------------------------------------------------
  // 1. POST /api/meetings/guest/request — REAL HTTP ROUTE INTEGRATION
  // ---------------------------------------------------------------------------
  console.log('\n[1] POST app/api/meetings/guest/request/route.ts');

  {
    const h = createGuestRoutesHarness({ meetings: sampleMeetings });

    // GRQ01: Valid public guest submission (public endpoint — no session required; 0 JWT issued pre-approval)
    const rOk = await h.requestRoute.POST({
      json: async () => ({
        publicId: 'mtg-pub-lk-a1',
        guestName: '  Dr. Grace Hopper  ',
        guestEmail: '  GRACE@navy.mil  ',
        guestOrganization: 'US Navy',
      }),
    });
    const rOkStr = JSON.stringify(rOk.body);
    assert(
      'GRQ01-POST-REQUEST-VALID',
      'POST /api/meetings/guest/request returns 200 PENDING with greq_ ID & 64-hex polling token, persists tenant/meeting scope, and issues zero LiveKit JWT or signing secret',
      rOk.status === 200 &&
        rOk.body.success === true &&
        rOk.body.status === 'PENDING' &&
        String(rOk.body.requestId).startsWith('greq_') &&
        /^[0-9a-f]{64}$/.test(rOk.body.requestToken) &&
        !('token' in rOk.body) &&
        !('livekitToken' in rOk.body) &&
        !rOkStr.includes(LK_SECRET) &&
        h.getCreateCalls() === 1 &&
        h.guestRows[0].tenant_id === TENANT_A &&
        h.guestRows[0].meeting_id === 'mtg_lk_a1'
    );

    // GRQ02: Invalid/missing inputs (missing meetingId, empty name, invalid email, malformed JSON)
    const callsBeforeInvalid = h.getCreateCalls();
    const rNoId = await h.requestRoute.POST({ json: async () => ({ guestName: 'A', guestEmail: 'a@b.com' }) });
    const rNoName = await h.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-lk-a1', guestName: '   ', guestEmail: 'a@b.com' }) });
    const rBadEmail = await h.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-lk-a1', guestName: 'A', guestEmail: 'not-an-email' }) });
    const rBadJson = await h.requestRoute.POST({ json: async () => { throw new Error('malformed json'); } });
    assert(
      'GRQ02-POST-REQUEST-INPUT-VALIDATION',
      'Missing meetingId, blank name, invalid email, and malformed JSON return HTTP 400 with 0 service writes',
      rNoId.status === 400 &&
        rNoName.status === 400 &&
        rBadEmail.status === 400 &&
        rBadJson.status === 400 &&
        h.getCreateCalls() === callsBeforeInvalid
    );

    // GRQ03: Unknown, soft-deleted, COMPLETED, CANCELLED, and google_meet meetings rejected fail-closed
    const callsBeforeState = h.getCreateCalls();
    const rUnknown = await h.requestRoute.POST({ json: async () => ({ publicId: 'non-existent', guestName: 'A', guestEmail: 'a@b.com' }) });
    const rDeleted = await h.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-del', guestName: 'A', guestEmail: 'a@b.com' }) });
    const rComp = await h.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-done', guestName: 'A', guestEmail: 'a@b.com' }) });
    const rCanc = await h.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-cancel', guestName: 'A', guestEmail: 'a@b.com' }) });
    const rGm = await h.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-gm-a1', guestName: 'A', guestEmail: 'a@b.com' }) });
    assert(
      'GRQ03-POST-REQUEST-MEETING-STATE-AND-PROVIDER-GUARDS',
      'Unknown/deleted return 404; COMPLETED/CANCELLED return 400; google_meet returns 400 PROVIDER_UNSUPPORTED with no Meet URL leaked & 0 writes',
      rUnknown.status === 404 &&
        rUnknown.body.error === 'MEETING_NOT_FOUND' &&
        rDeleted.status === 404 &&
        rComp.status === 400 &&
        rComp.body.error === 'MEETING_ENDED' &&
        rCanc.status === 400 &&
        rCanc.body.error === 'MEETING_CANCELLED' &&
        rGm.status === 400 &&
        rGm.body.error === 'PROVIDER_UNSUPPORTED' &&
        !JSON.stringify(rGm.body).includes('meet.google.com') &&
        h.getCreateCalls() === callsBeforeState
    );

    // GRQ04: Duplicate guest request creates independent PENDING row (no privilege escalation, no token)
    const rDup = await h.requestRoute.POST({
      json: async () => ({ publicId: 'mtg-pub-lk-a1', guestName: 'Dr. Grace Hopper', guestEmail: 'grace@navy.mil' }),
    });
    assert(
      'GRQ04-POST-REQUEST-DUPLICATE-BEHAVIOR',
      'Second submission creates a distinct PENDING requestId/requestToken without issuing any LiveKit token',
      rDup.status === 200 &&
        rDup.body.requestId !== rOk.body.requestId &&
        rDup.body.requestToken !== rOk.body.requestToken &&
        !('token' in rDup.body)
    );

    // GRQ05: Rate-limit (429), DB persistence error (500 PERSISTENCE_ERROR), and thrown service error (500, no secret leak)
    const hRate = createGuestRoutesHarness({ meetings: sampleMeetings, rateAllowed: false });
    const rRate = await hRate.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-lk-a1', guestName: 'A', guestEmail: 'a@b.com' }) });

    const hFailDb = createGuestRoutesHarness({ meetings: sampleMeetings, failInsert: true });
    const rFailDb = await hFailDb.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-lk-a1', guestName: 'A', guestEmail: 'a@b.com' }) });

    const hThrowDb = createGuestRoutesHarness({ meetings: sampleMeetings, throwInsert: true });
    const rThrowDb = await hThrowDb.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-lk-a1', guestName: 'A', guestEmail: 'a@b.com' }) });

    assert(
      'GRQ05-POST-REQUEST-RATELIMIT-AND-FAILURES',
      'Rate limit returns 429 RATE_LIMITED with Retry-After; DB error & throw return 500 PERSISTENCE_ERROR with zero secret leak',
      rRate.status === 429 &&
        rRate.body.error === 'RATE_LIMITED' &&
        rRate.headers['Retry-After'] === '42' &&
        rFailDb.status === 500 &&
        rFailDb.body.error === 'PERSISTENCE_ERROR' &&
        rThrowDb.status === 500 &&
        rThrowDb.body.error === 'PERSISTENCE_ERROR' &&
        !JSON.stringify(rThrowDb.body).includes(LK_SECRET)
    );
  }

  // GRQ06: Finding V-03 — unauthenticated lookup succeeds via parameterized service client & rejects PostgREST injection
  {
    const hV03 = createGuestRoutesHarness({ meetings: sampleMeetings, sessionRef: { current: null } });
    const injectionPayloads = [
      'mtg-pub-lk-a1,id.eq.other',
      'mtg-pub-lk-a1.or.(tenant_id.neq.null)',
      '../etc/passwd',
      'mtg pub with spaces',
      'ab',
    ];
    let allInjectionsBlocked = true;
    for (const badId of injectionPayloads) {
      const rInj = await hV03.requestRoute.POST({
        json: async () => ({ publicId: badId, guestName: 'Attacker', guestEmail: 'a@example.com' }),
      });
      if (rInj.status !== 404 || rInj.body.error !== 'MEETING_NOT_FOUND') {
        allInjectionsBlocked = false;
      }
    }
    const rUnauthValid = await hV03.requestRoute.POST({
      json: async () => ({
        publicId: 'mtg-pub-lk-a1',
        guestName: 'Unauth Public Guest',
        guestEmail: 'public.guest@example.com',
      }),
    });
    assert(
      'GRQ06-FINDING-V03-INJECTION-AND-UNAUTH-LOOKUP',
      'Finding V-03: rejects PostgREST filter-injection identifiers with 404 MEETING_NOT_FOUND and allows unauthenticated valid guest request',
      allInjectionsBlocked &&
        rUnauthValid.status === 200 &&
        rUnauthValid.body.status === 'PENDING' &&
        hV03.guestRows.length === 1,
      `allInjectionsBlocked=${allInjectionsBlocked} unauthStatus=${rUnauthValid.status} rows=${hV03.guestRows.length}`
    );
  }

  // ---------------------------------------------------------------------------
  // 2. GET /api/meetings/guest/requests — REAL HTTP ROUTE INTEGRATION
  // ---------------------------------------------------------------------------
  console.log('\n[2] GET app/api/meetings/guest/requests/route.ts');

  {
    const sessionRef = { current: null };
    const h = createGuestRoutesHarness({
      meetings: sampleMeetings,
      personnel: [
        { id: 'pers_fac_a1', user_id: 'uid_fac_a1', tenant_id: TENANT_A },
        { id: 'pers_fac_unassigned', user_id: 'uid_fac_other', tenant_id: TENANT_A },
      ],
      cohorts: [{ id: 'coh_a1', lead_facilitator_id: 'pers_fac_a1', tenant_id: TENANT_A }],
      sessionRef,
    });

    // Seed one request in Tenant A meeting and one in Tenant B meeting
    await h.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-lk-a1', guestName: 'Guest A', guestEmail: 'ga@test.org' }) });
    await h.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-lk-b1', guestName: 'Guest B', guestEmail: 'gb@test.org' }) });

    // GRL01: Unauthenticated (401) and forbidden roles (Finance Manager, Finance Staff, Finance Viewer, Staff, Student, unassigned Facilitator -> 403)
    const rUnauth = await h.requestsRoute.GET({ url: 'http://localhost/api/meetings/guest/requests?publicId=mtg-pub-lk-a1' });
    let allBadRolesDenied = true;
    for (const badRole of ['Finance Manager', 'Finance Staff', 'Finance Viewer', 'Staff', 'Student']) {
      sessionRef.current = { user: { id: 'uid_bad' }, role: badRole, tenantId: TENANT_A };
      const rRole = await h.requestsRoute.GET({ url: 'http://localhost/api/meetings/guest/requests?publicId=mtg-pub-lk-a1' });
      if (rRole.status !== 403) allBadRolesDenied = false;
    }
    sessionRef.current = { user: { id: 'uid_fac_other' }, role: 'Facilitator', tenantId: TENANT_A };
    const rUnassignedFac = await h.requestsRoute.GET({ url: 'http://localhost/api/meetings/guest/requests?publicId=mtg-pub-lk-a1' });

    assert(
      'GRL01-GET-REQUESTS-AUTH-AND-RBAC',
      'GET /api/meetings/guest/requests returns 401 unauth and 403 for Finance Manager/Finance Staff/Finance Viewer/Staff/Student/unassigned Facilitator',
      rUnauth.status === 401 && allBadRolesDenied && rUnassignedFac.status === 403 && rUnassignedFac.body.error === 'FORBIDDEN'
    );

    // GRL02: Cross-tenant Super Admin denied (404 MEETING_NOT_FOUND, zero existence leak)
    sessionRef.current = { user: { id: 'uid_sa_b' }, role: 'Super Admin', tenantId: TENANT_B };
    const rCrossTenant = await h.requestsRoute.GET({ url: 'http://localhost/api/meetings/guest/requests?publicId=mtg-pub-lk-a1' });
    assert(
      'GRL02-GET-REQUESTS-CROSS-TENANT-DENIED',
      'Cross-tenant Super Admin receives 404 MEETING_NOT_FOUND and zero Tenant A records',
      rCrossTenant.status === 404 && rCrossTenant.body.error === 'MEETING_NOT_FOUND' && !JSON.stringify(rCrossTenant.body).includes('ga@test.org')
    );

    // GRL03: Authorized Super Admin & assigned Facilitator get scoped sanitized list (zero requestToken/livekitToken/secrets)
    sessionRef.current = { user: { id: 'uid_sa_a' }, role: 'Super Admin', tenantId: TENANT_A };
    const rSa = await h.requestsRoute.GET({ url: 'http://localhost/api/meetings/guest/requests?publicId=mtg-pub-lk-a1' });
    sessionRef.current = { user: { id: 'uid_fac_a1' }, role: 'Facilitator', tenantId: TENANT_A };
    const rFac = await h.requestsRoute.GET({ url: 'http://localhost/api/meetings/guest/requests?publicId=mtg-pub-lk-a1' });
    const saStr = JSON.stringify(rSa.body);
    const persistedTokenA = h.guestRows.find((r) => r.guest_email === 'ga@test.org').request_token;
    assert(
      'GRL03-GET-REQUESTS-AUTHORIZED-AND-SCRUBBED',
      'Authorized Super Admin & assigned Facilitator receive 200 with strictly Tenant A meeting requests and zero requestToken/livekitToken/Tenant B leakage',
      rSa.status === 200 &&
        rSa.body.success === true &&
        rSa.body.requests.length === 1 &&
        rSa.body.requests[0].guestEmail === 'ga@test.org' &&
        !('requestToken' in rSa.body.requests[0]) &&
        !('livekitToken' in rSa.body.requests[0]) &&
        !('livekitServerUrl' in rSa.body.requests[0]) &&
        !saStr.includes(persistedTokenA) &&
        !saStr.includes('gb@test.org') &&
        !saStr.includes(TENANT_B) &&
        rFac.status === 200 &&
        rFac.body.requests.length === 1
    );

    // GRL04: Empty list returns 200 { success: true, requests: [] }; DB error returns 500 PERSISTENCE_ERROR; missing id returns 400
    sessionRef.current = { user: { id: 'uid_sa_a' }, role: 'Super Admin', tenantId: TENANT_A };
    const rNoParam = await h.requestsRoute.GET({ url: 'http://localhost/api/meetings/guest/requests' });
    const rEmpty = await h.requestsRoute.GET({ url: 'http://localhost/api/meetings/guest/requests?publicId=mtg-pub-done' });

    const hErr = createGuestRoutesHarness({ meetings: sampleMeetings, sessionRef, failList: true });
    const rDbErr = await hErr.requestsRoute.GET({ url: 'http://localhost/api/meetings/guest/requests?publicId=mtg-pub-lk-a1' });

    assert(
      'GRL04-GET-REQUESTS-EMPTY-AND-DB-ERROR',
      'Missing publicId returns 400; empty meeting returns 200 []; DB error returns 500 PERSISTENCE_ERROR',
      rNoParam.status === 400 &&
        rEmpty.status === 200 &&
        Array.isArray(rEmpty.body.requests) &&
        rEmpty.body.requests.length === 0 &&
        rDbErr.status === 500 &&
        rDbErr.body.error === 'PERSISTENCE_ERROR'
    );
  }

  // ---------------------------------------------------------------------------
  // 3. POST /api/meetings/guest/decision & GET /api/meetings/guest/status — REAL HTTP ROUTES
  // ---------------------------------------------------------------------------
  console.log('\n[3] POST app/api/meetings/guest/decision/route.ts & GET status/route.ts');

  {
    const sessionRef = { current: null };
    const h = createGuestRoutesHarness({
      meetings: sampleMeetings,
      personnel: [
        { id: 'pers_fac_a1', user_id: 'uid_fac_a1', tenant_id: TENANT_A },
        { id: 'pers_fac_unassigned', user_id: 'uid_fac_other', tenant_id: TENANT_A },
      ],
      sessionRef,
    });

    const subApprove = await h.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-lk-a1', guestName: 'Approve Guest', guestEmail: 'app@test.org' }) });
    const subReject = await h.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-lk-a1', guestName: 'Reject Guest', guestEmail: 'rej@test.org' }) });

    // Status polling BEFORE approval returns PENDING with zero LiveKit token
    const pollPending = await h.statusRoute.GET({
      url: `http://localhost/api/meetings/guest/status?requestId=${subApprove.body.requestId}&requestToken=${subApprove.body.requestToken}`,
    });
    assert(
      'GDS01-STATUS-PENDING-NO-TOKEN',
      'GET /api/meetings/guest/status returns 200 PENDING with zero LiveKit token prior to approval',
      pollPending.status === 200 && pollPending.body.status === 'PENDING' && !('token' in pollPending.body)
    );

    // GDS02: Unauthenticated (401), missing/invalid params (400), forbidden roles (Finance Manager/Staff/Student/unassigned Facilitator -> 403), cross-tenant (404)
    const rUnauth = await h.callDecisionRoute({ requestId: subApprove.body.requestId, decision: 'APPROVE', publicId: 'mtg-pub-lk-a1' });
    sessionRef.current = { user: { id: 'uid_sa_a' }, role: 'Super Admin', tenantId: TENANT_A };
    const rNoReqId = await h.callDecisionRoute({ decision: 'APPROVE', publicId: 'mtg-pub-lk-a1' });
    const rBadDec = await h.callDecisionRoute({ requestId: subApprove.body.requestId, decision: 'PROMOTE_ADMIN', publicId: 'mtg-pub-lk-a1' });
    const rNoMtgId = await h.callDecisionRoute({ requestId: subApprove.body.requestId, decision: 'APPROVE' });

    let badRoleBlocked = true;
    for (const r of ['Finance Manager', 'Finance Staff', 'Staff', 'Student']) {
      sessionRef.current = { user: { id: 'u_bad' }, role: r, tenantId: TENANT_A };
      const resp = await h.callDecisionRoute({ requestId: subApprove.body.requestId, decision: 'APPROVE', publicId: 'mtg-pub-lk-a1' });
      if (resp.status !== 403) badRoleBlocked = false;
    }
    sessionRef.current = { user: { id: 'uid_fac_other' }, role: 'Facilitator', tenantId: TENANT_A };
    const rUnassigned = await h.callDecisionRoute({ requestId: subApprove.body.requestId, decision: 'APPROVE', publicId: 'mtg-pub-lk-a1' });

    sessionRef.current = { user: { id: 'uid_sa_b' }, role: 'Super Admin', tenantId: TENANT_B };
    const rCross = await h.callDecisionRoute({ requestId: subApprove.body.requestId, decision: 'APPROVE', publicId: 'mtg-pub-lk-a1' });

    assert(
      'GDS02-DECISION-AUTH-VALIDATION-AND-TENANT-GUARDS',
      'POST /api/meetings/guest/decision enforces 401 unauth, 400 invalid/missing fields, 403 unauthorized roles/unassigned Facilitator, and 404 cross-tenant',
      rUnauth.status === 401 &&
        rNoReqId.status === 400 &&
        rBadDec.status === 400 &&
        rNoMtgId.status === 400 &&
        badRoleBlocked &&
        rUnassigned.status === 403 &&
        rCross.status === 404
    );

    // GDS03: Authorized assigned Facilitator APPROVES -> 200 APPROVED, host response exposes NO token/secret; guest status poll receives real HS256 JWT (roomAdmin:false, roomCreate:false, 7200s TTL)
    sessionRef.current = { user: { id: 'uid_fac_a1' }, role: 'Facilitator', tenantId: TENANT_A };
    const rApprove = await h.callDecisionRoute({
      requestId: subApprove.body.requestId,
      decision: 'APPROVE',
      publicId: 'mtg-pub-lk-a1',
    });
    const rApproveStr = JSON.stringify(rApprove.body);

    const pollApproved = await h.statusRoute.GET({
      url: `http://localhost/api/meetings/guest/status?requestId=${subApprove.body.requestId}&requestToken=${subApprove.body.requestToken}`,
    });
    const jwt = decodeAndVerifyHs256Jwt(pollApproved.body.token, LK_SECRET);
    const jwtMeta = jwt.payload ? JSON.parse(jwt.payload.metadata) : null;
    const ttl = jwt.payload ? jwt.payload.exp - (jwt.payload.nbf + 5) : -1;

    assert(
      'GDS03-DECISION-APPROVE-AND-REAL-GUEST-JWT',
      'Assigned Facilitator APPROVE returns 200 without leaking token/secret; guest status poll returns valid HS256 GUEST JWT (roomAdmin=false, roomCreate=false, isHost=false, 7200s TTL)',
      rApprove.status === 200 &&
        rApprove.body.success === true &&
        rApprove.body.status === 'APPROVED' &&
        !('token' in rApprove.body) &&
        !('livekitToken' in rApprove.body) &&
        !rApproveStr.includes(LK_SECRET) &&
        !rApproveStr.includes(subApprove.body.requestToken) &&
        pollApproved.status === 200 &&
        pollApproved.body.status === 'APPROVED' &&
        pollApproved.body.serverUrl === LK_URL &&
        jwt.validSig === true &&
        jwt.header.alg === 'HS256' &&
        jwt.payload.sub === `guest_${subApprove.body.requestId}` &&
        jwt.payload.video.room === 'mtg-pub-lk-a1' &&
        jwt.payload.video.roomAdmin === false &&
        jwt.payload.video.roomCreate === false &&
        jwtMeta &&
        jwtMeta.role === 'GUEST' &&
        jwtMeta.isHost === false &&
        ttl === 7200
    );

    // GDS04: Duplicate APPROVE replay -> 409 INVALID_TRANSITION; REJECT -> 200 REJECTED; re-approving REJECTED -> 409 INVALID_TRANSITION; REVOKE -> 200 REVOKED + clears token
    const rReplay = await h.callDecisionRoute({
      requestId: subApprove.body.requestId,
      decision: 'APPROVE',
      publicId: 'mtg-pub-lk-a1',
    });
    const rReject = await h.callDecisionRoute({
      requestId: subReject.body.requestId,
      decision: 'REJECT',
      publicId: 'mtg-pub-lk-a1',
    });
    const rReapproveRejected = await h.callDecisionRoute({
      requestId: subReject.body.requestId,
      decision: 'APPROVE',
      publicId: 'mtg-pub-lk-a1',
    });
    const rRevoke = await h.callDecisionRoute({
      requestId: subApprove.body.requestId,
      decision: 'REVOKE',
      publicId: 'mtg-pub-lk-a1',
    });
    const pollRevoked = await h.statusRoute.GET({
      url: `http://localhost/api/meetings/guest/status?requestId=${subApprove.body.requestId}&requestToken=${subApprove.body.requestToken}`,
    });

    assert(
      'GDS04-DECISION-REPLAY-REJECT-AND-REVOKE',
      'Duplicate APPROVE & re-approving REJECTED return 409 INVALID_TRANSITION; REJECT returns 200 REJECTED; REVOKE returns 200 REVOKED with revocationScope & clears polled token',
      rReplay.status === 409 &&
        rReplay.body.error === 'INVALID_TRANSITION' &&
        rReject.status === 200 &&
        rReject.body.status === 'REJECTED' &&
        rReapproveRejected.status === 409 &&
        rReapproveRejected.body.error === 'INVALID_TRANSITION' &&
        rRevoke.status === 200 &&
        rRevoke.body.status === 'REVOKED' &&
        rRevoke.body.revocationScope === 'DB_TOKEN_CLEARED_AND_TERMINAL_ONLY' &&
        pollRevoked.status === 200 &&
        pollRevoked.body.status === 'REVOKED' &&
        !('token' in pollRevoked.body)
    );

    // GDS05: Token-generation failure fails safely with 500 TOKEN_ERROR and leaks zero signing secret; status DB error -> 500 SERVICE_UNAVAILABLE
    const hTokFail = createGuestRoutesHarness({
      meetings: sampleMeetings,
      sessionRef: { current: { user: { id: 'uid_sa_a' }, role: 'Super Admin', tenantId: TENANT_A } },
      failTokenSign: true,
    });
    const subTokFail = await hTokFail.requestRoute.POST({ json: async () => ({ publicId: 'mtg-pub-lk-a1', guestName: 'Tok Fail', guestEmail: 'tf@test.org' }) });
    const rTokFail = await hTokFail.callDecisionRoute({
      requestId: subTokFail.body.requestId,
      decision: 'APPROVE',
      publicId: 'mtg-pub-lk-a1',
    });

    const hStatusErr = createGuestRoutesHarness({ meetings: sampleMeetings, failStatusRead: true });
    const rStatusErr = await hStatusErr.statusRoute.GET({
      url: 'http://localhost/api/meetings/guest/status?requestId=greq_1&requestToken=tok_1',
    });
    const rStatusBadParams = await hStatusErr.statusRoute.GET({
      url: 'http://localhost/api/meetings/guest/status?requestId=greq_1',
    });

    assert(
      'GDS05-DECISION-TOKEN-FAIL-AND-STATUS-ERROR',
      'LiveKit signing failure returns 500 TOKEN_ERROR with zero secret leak; status DB error returns 503 SERVICE_UNAVAILABLE; missing status param returns 400',
      rTokFail.status === 500 &&
        rTokFail.body.error === 'TOKEN_ERROR' &&
        !JSON.stringify(rTokFail.body).includes(LK_SECRET) &&
        rStatusErr.status === 503 &&
        rStatusErr.body.error === 'SERVICE_UNAVAILABLE' &&
        rStatusBadParams.status === 400
    );
  }

  // ---------------------------------------------------------------------------
  // 4. ShareMeetingModal.tsx — REAL REACT SSR RENDERING & INTERACTIVE RUNTIME TESTS
  // ---------------------------------------------------------------------------
  console.log('\n[4] components/meetings/ShareMeetingModal.tsx — Real Runtime Rendering & Interaction');

  const realModalMod = loadTsModule('components/meetings/ShareMeetingModal.tsx', { react: React });
  const ShareMeetingModal = realModalMod.ShareMeetingModal;

  // UI01: Real ReactDOMServer.renderToStaticMarkup — Closed (null), LiveKit, Valid Google Meet, Missing Optional Fields, Unsupported Provider
  {
    const htmlClosed = ReactDOMServer.renderToStaticMarkup(
      React.createElement(ShareMeetingModal, { meeting: null, onClose: () => {} })
    );
    const htmlLk = ReactDOMServer.renderToStaticMarkup(
      React.createElement(ShareMeetingModal, {
        meeting: {
          id: 'm_lk',
          publicId: 'mtg-ui-lk-1',
          title: 'Distributed Systems 101',
          sfuProvider: 'livekit',
          scheduledStart: '2026-10-15T10:00:00Z',
          scheduledEnd: '2026-10-15T12:00:00Z',
          // Optional cohortCode & facilitatorName omitted intentionally
        },
        onClose: () => {},
      })
    );
    const htmlGmValid = ReactDOMServer.renderToStaticMarkup(
      React.createElement(ShareMeetingModal, {
        meeting: {
          id: 'm_gm',
          publicId: 'mtg-ui-gm-1',
          title: 'Cloud Seminar',
          cohortCode: 'CLD-2026',
          facilitatorName: 'Dr. Balogun',
          sfuProvider: 'google_meet',
          providerRoomUrl: 'https://meet.google.com/abc-defg-hij?authuser=0',
          scheduledStart: '2026-10-15T10:00:00Z',
          scheduledEnd: '2026-10-15T12:00:00Z',
        },
        onClose: () => {},
      })
    );
    const htmlUnsupported = ReactDOMServer.renderToStaticMarkup(
      React.createElement(ShareMeetingModal, {
        meeting: {
          id: 'm_unk',
          publicId: 'mtg-ui-unk',
          title: 'Unknown Provider Session',
          sfuProvider: 'unknown',
          scheduledStart: '2026-10-15T10:00:00Z',
          scheduledEnd: '2026-10-15T12:00:00Z',
        },
        onClose: () => {},
      })
    );

    assert(
      'UI01-SSR-RENDER-STATES',
      'ShareMeetingModal renders empty when closed (null), displays LiveKit URL & fallback labels for missing optional fields, displays valid Google Meet URL with query, and warns on unsupported provider',
      htmlClosed === '' &&
        htmlLk.includes('Distributed Systems 101') &&
        htmlLk.includes('Live Classroom') &&
        htmlLk.includes('Course Facilitator') &&
        htmlLk.includes('Clasptek LiveKit') &&
        htmlLk.includes('https://app.clasptek.org/meet/mtg-ui-lk-1') &&
        htmlGmValid.includes('Cloud Seminar') &&
        htmlGmValid.includes('CLD-2026') &&
        htmlGmValid.includes('Google Meet') &&
        htmlGmValid.includes('https://meet.google.com/abc-defg-hij?authuser=0') &&
        !htmlGmValid.includes('Missing Conference Link') &&
        htmlUnsupported.includes('Unsupported provider')
    );
  }

  // UI02: Real React SSR rendering across ALL 11 invalid Google Meet URLs (including stored leading/trailing space!)
  {
    const invalidModalUrls = [
      'https://evil.example.com/abc-defg-hij',
      'https://sub.meet.google.com/abc-defg-hij',
      'http://meet.google.com/abc-defg-hij',
      'https://meet.google.com:443/abc-defg-hij',
      'https://user:pass@meet.google.com/abc-defg-hij',
      'https://meet.google.com/abc-defg-hij#frag',
      'https://meet.google.com/abc-defg-hij?authuser=0#frag',
      'https://meet.google.com/fake-code',
      'https://meet.google.com/ABC-DEFG-HIJ',
      ' https://meet.google.com/abc-defg-hij',
      'https://meet.google.com/abc-defg-hij ',
    ];
    let allInvalidBlockedInUi = true;
    let failedUrl = '';
    for (const badUrl of invalidModalUrls) {
      const html = ReactDOMServer.renderToStaticMarkup(
        React.createElement(ShareMeetingModal, {
          meeting: {
            id: 'm_bad',
            publicId: 'mtg-bad',
            title: 'Invalid Meet',
            sfuProvider: 'google_meet',
            providerRoomUrl: badUrl,
            scheduledStart: '2026-10-15T10:00:00Z',
            scheduledEnd: '2026-10-15T12:00:00Z',
          },
          onClose: () => {},
        })
      );
      if (
        !html.includes('Missing Conference Link') ||
        !html.includes('disabled=""') ||
        html.includes(badUrl.trim())
      ) {
        allInvalidBlockedInUi = false;
        failedUrl = badUrl;
        break;
      }
    }
    assert(
      'UI02-SSR-INVALID-AND-STORED-WHITESPACE-URLS-BLOCKED',
      'ShareMeetingModal rejects all 11 invalid Google Meet URLs (bad host, subdomain, http, :443, credentials, fragments, bad/uppercase code, leading/trailing stored spaces) with disabled Copy Link & zero invalid URL rendered',
      allInvalidBlockedInUi,
      failedUrl ? `Rendered invalid URL: ${JSON.stringify(failedUrl)}` : ''
    );
  }

  // UI03: Interactive runtime test — Copy Link (clipboard success + rejection), Copy Full Text, WhatsApp sharing, Escape keydown
  {
    const origNav = global.navigator;
    const origWin = global.window;
    const copiedTexts = [];
    const openedUrls = [];
    const keyListeners = [];
    let closedCount = 0;
    let failClipboard = false;

    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (txt) => {
            if (failClipboard) throw new Error('Clipboard permission denied');
            copiedTexts.push(txt);
          },
        },
      },
    });
    global.window = {
      location: { origin: 'https://app.clasptek.org', href: '' },
      open: (u, target, rel) => openedUrls.push({ u, target, rel }),
      addEventListener: (ev, fn) => {
        if (ev === 'keydown') keyListeners.push(fn);
      },
      removeEventListener: () => {},
    };

    try {
      const runner = createInteractiveModalRunner({
        meeting: {
          id: 'm_int_1',
          publicId: 'mtg-int-1',
          title: 'Interactive Class',
          facilitatorName: 'Engr. Ada',
          sfuProvider: 'google_meet',
          providerRoomUrl: 'https://meet.google.com/abc-defg-hij?authuser=0',
          scheduledStart: '2026-10-15T10:00:00Z',
          scheduledEnd: '2026-10-15T12:00:00Z',
        },
        onClose: () => closedCount++,
      });
      const cleanup = runner.runEffects();

      // Copy Link (success)
      const copyBtn = runner.findButton('Copy Link');
      await copyBtn.props.onClick();
      const copiedTextShown = runner.textOf().includes('✓ Copied!');

      // Copy Link (clipboard rejection does not crash and resets copied=false)
      failClipboard = true;
      await runner.findButton('Copied!').props.onClick();
      const revertedOnReject = runner.textOf().includes('Copy Link') && !runner.textOf().includes('✓ Copied!');
      failClipboard = false;

      // Copy Full Text
      await runner.findButton('Copy Full Text').props.onClick();

      // Switch to WhatsApp tab, enter phone, click Launch WhatsApp
      runner.findButton('WhatsApp').props.onClick();
      const waInput = runner.findInputs()[0];
      waInput.props.onChange({ target: { value: '08012345678' } });
      runner.findButton('Launch WhatsApp').props.onClick();

      // Escape key triggers onClose
      keyListeners.forEach((fn) => fn({ key: 'Escape' }));
      cleanup();

      assert(
        'UI03-INTERACTIVE-CLIPBOARD-WHATSAPP-ESCAPE',
        'ShareMeetingModal runtime handlers copy exact Google Meet URL, handle clipboard rejection gracefully, format WhatsApp wa.me/234... link with noopener,noreferrer, and close on Escape',
        copiedTexts[0] === 'https://meet.google.com/abc-defg-hij?authuser=0' &&
          copiedTextShown &&
          revertedOnReject &&
          copiedTexts[1] &&
          copiedTexts[1].includes('https://meet.google.com/abc-defg-hij?authuser=0') &&
          openedUrls.length === 1 &&
          openedUrls[0].u.startsWith('https://wa.me/2348012345678?text=') &&
          openedUrls[0].rel === 'noopener,noreferrer' &&
          closedCount === 1
      );
    } finally {
      Object.defineProperty(global, 'navigator', { configurable: true, value: origNav });
      global.window = origWin;
    }
  }

  // UI04: Interactive runtime test — Email Invitation submission (valid send + loading lock + fallbackMailto + server error + network error + invalid stored URL blocks fetch!)
  {
    const origFetch = global.fetch;
    const origWin = global.window;
    const fetchCalls = [];
    let fetchMode = 'success';
    let resolveInFlight = null;

    global.window = {
      location: { origin: 'https://app.clasptek.org', href: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    global.fetch = (url, opts) => {
      fetchCalls.push({ url, body: JSON.parse(opts.body) });
      if (fetchMode === 'deferred') {
        return new Promise((resolve) => {
          resolveInFlight = () =>
            resolve({
              ok: true,
              json: async () => ({ success: true, feedback: 'Invitation sent to 2 recipient(s).' }),
            });
        });
      }
      if (fetchMode === 'fallback') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: false,
            fallbackMailto: 'mailto:a@clasptek.org?subject=Test&body=Join',
            message: 'Opening email client...',
          }),
        });
      }
      if (fetchMode === 'server_error') {
        return Promise.resolve({
          ok: false,
          json: async () => ({ error: 'INVALID_MEETING_URL', message: 'Google Meet conference URL is invalid.' }),
        });
      }
      return Promise.reject(new Error('ECONNREFUSED'));
    };

    try {
      // 1. Valid Google Meet URL: loading state prevents duplicate submit, sends exact payload, clears input on success
      const runnerOk = createInteractiveModalRunner({
        meeting: {
          id: 'm_em_1',
          publicId: 'mtg-em-1',
          title: 'Email Test Class',
          sfuProvider: 'google_meet',
          providerRoomUrl: 'https://meet.google.com/abc-defg-hij',
          scheduledStart: '2026-10-15T10:00:00Z',
          scheduledEnd: '2026-10-15T12:00:00Z',
        },
        onClose: () => {},
      });
      runnerOk.findButton('Email Invitation').props.onClick();
      const emailInput = runnerOk.findInputs()[0];
      emailInput.props.onChange({ target: { value: 'Student1@clasptek.org, Guest@partner.com' } });

      fetchMode = 'deferred';
      const pendingPromise = runnerOk.findForm().props.onSubmit({ preventDefault: () => {} });
      const submitBtnWhileLoading = runnerOk.findButton('Sending...');
      const disabledWhileSending = Boolean(submitBtnWhileLoading && submitBtnWhileLoading.props.disabled === true);
      resolveInFlight();
      await pendingPromise;
      const successFeedbackShown = runnerOk.textOf().includes('Invitation sent to 2 recipient(s).');

      // 2. Fallback mailto redirect
      runnerOk.findInputs()[0].props.onChange({ target: { value: 'a@clasptek.org' } });
      fetchMode = 'fallback';
      await runnerOk.findForm().props.onSubmit({ preventDefault: () => {} });
      const mailtoTriggered = global.window.location.href === 'mailto:a@clasptek.org?subject=Test&body=Join';

      // 3. Server error feedback
      runnerOk.findInputs()[0].props.onChange({ target: { value: 'a@clasptek.org' } });
      fetchMode = 'server_error';
      await runnerOk.findForm().props.onSubmit({ preventDefault: () => {} });
      const serverErrShown = runnerOk.textOf().includes('Google Meet conference URL is invalid.');

      // 4. Network error feedback
      runnerOk.findInputs()[0].props.onChange({ target: { value: 'a@clasptek.org' } });
      fetchMode = 'network_error';
      await runnerOk.findForm().props.onSubmit({ preventDefault: () => {} });
      const netErrShown = runnerOk.textOf().includes('Network error communicating with email dispatch service.');

      // 5. Invalid stored Google Meet URL (leading space) prevents /api/meetings/invite fetch completely & renders no invalid URL in mailto
      const callsBeforeBad = fetchCalls.length;
      const runnerBad = createInteractiveModalRunner({
        meeting: {
          id: 'm_em_bad',
          publicId: 'mtg-em-bad',
          title: 'Bad Stored Link Class',
          sfuProvider: 'google_meet',
          providerRoomUrl: ' https://meet.google.com/abc-defg-hij',
          scheduledStart: '2026-10-15T10:00:00Z',
          scheduledEnd: '2026-10-15T12:00:00Z',
        },
        onClose: () => {},
      });
      runnerBad.findButton('Email Invitation').props.onClick();
      runnerBad.findInputs()[0].props.onChange({ target: { value: 'a@clasptek.org' } });
      await runnerBad.findForm().props.onSubmit({ preventDefault: () => {} });
      const badFeedbackShown = runnerBad.textOf().includes('No valid meeting URL is available to share.');
      const badMailtoLink = runnerBad.findLinks()[0];
      const badMailtoSafe = Boolean(badMailtoLink && !decodeURIComponent(badMailtoLink.props.href).includes('meet.google.com'));

      assert(
        'UI04-INTERACTIVE-EMAIL-DISPATCH-AND-GUARDS',
        'ShareMeetingModal disables submit while loading, sends lowercased recipients to /api/meetings/invite, handles success/fallbackMailto/server-error/network-error, and blocks invite fetch on invalid stored URL (0 calls, no invalid URL in mailto)',
        disabledWhileSending &&
          successFeedbackShown &&
          fetchCalls[0].url === '/api/meetings/invite' &&
          fetchCalls[0].body.meetingId === 'm_em_1' &&
          fetchCalls[0].body.recipients.length === 2 &&
          fetchCalls[0].body.recipients[0] === 'student1@clasptek.org' &&
          mailtoTriggered &&
          serverErrShown &&
          netErrShown &&
          fetchCalls.length === callsBeforeBad &&
          badFeedbackShown &&
          badMailtoSafe &&
          !runnerBad.textOf().includes(LK_SECRET)
      );
    } finally {
      global.fetch = origFetch;
      global.window = origWin;
    }
  }

  console.log('\n========================================================================');
  console.log(` PHASE 2B.6.60 (AUTH-21) RESULT: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
  console.log(' DISCLAIMER: Offline mocked persistence, auth, browser APIs & in-process JWT signing ONLY.');
  console.log(' Does NOT prove live PostgreSQL RLS/RPCs, live provider APIs, or real browser DOM rendering.');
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
