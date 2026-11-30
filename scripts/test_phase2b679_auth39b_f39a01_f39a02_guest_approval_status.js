'use strict';

/**
 * scripts/test_phase2b679_auth39b_f39a01_f39a02_guest_approval_status.js
 * Focused offline regression suite for:
 *   CLASPTEK Phase 2B.6.79 (AUTH-39B) — F-39A-01 & F-39A-02 Guest Approval DB-Status Integrity
 *
 * Exercises REAL transpiled production modules with database-shaped snake_case rows:
 *   - lib/meetings/queries.ts (real mapDbRowToMeeting — verifies display compatibility AND
 *     proves approval path is decoupled from display fallback coercion)
 *   - lib/meetings/guest-decision-core.ts (real mapDbRowToGuestDecisionMeeting,
 *     isApprovalEligibleMeetingStatus, isPublicTokenParticipantAccess, executeGuestDecisionInternal)
 *   - lib/meetings/guest-requests.ts (real createGuestRequest, decideGuestRequest, lookupGuestRequestByToken)
 *   - app/api/meetings/guest/decision/route.ts (real POST HTTP route handler)
 *   - lib/meetings/sfu.ts (real LiveKitService HS256 JWT signing)
 *   - app/meet/[id]/MeetLandingClient.tsx (React 19 SSR + real executeGuestRequestSubmission & handleGuestSubmit)
 *
 * DISCLAIMER: Offline mocked Supabase persistence, mocked auth sessions, mocked fetch,
 * and in-process HS256 JWT signing ONLY. Does NOT prove live PostgreSQL RLS/grants,
 * live Supabase catalog state, or live LiveKit server verification.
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

function verifyHs256Jwt(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { valid: false, payload: null };
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${parts[0]}.${parts[1]}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return {
    valid: parts[2] === sig,
    payload: JSON.parse(Buffer.from(padded, 'base64').toString('utf8')),
  };
}

const LK_URL = 'wss://livekit-auth39b.clasptek.local';
const LK_KEY = 'API_AUTH39B_KEY';
const LK_SECRET = 'SECRET_AUTH39B_SIGNING_KEY_DO_NOT_LEAK_39B';
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

function makeDbMeetingRow(overrides = {}) {
  const base = {
    id: 'mtg_1',
    tenant_id: TENANT_A,
    public_id: 'pub-1',
    title: 'Enterprise Session',
    description: null,
    cohort_id: 'coh_1',
    training_session_id: null,
    facilitator_id: 'pers_fac_1',
    scheduled_start: '2026-12-01T10:00:00Z',
    scheduled_end: '2026-12-01T11:00:00Z',
    actual_start: null,
    actual_end: null,
    status: 'LIVE',
    participant_access: 'PUBLIC_TOKEN',
    provider: 'LIVEKIT',
    provider_room_id: 'pub-1',
    provider_room_url: null,
    settings: { allowChat: true, allowScreenShare: true, muteOnEntry: false },
    recording_enabled: false,
    recording_status: 'NOT_STARTED',
    recording_metadata: {},
    created_by: 'uid_sa_a',
    created_at: '2026-11-30T00:00:00Z',
    updated_at: '2026-11-30T00:00:00Z',
    deleted_at: null,
  };
  const merged = { ...base, ...overrides };
  if (Object.prototype.hasOwnProperty.call(overrides, 'participant_access') && overrides.participant_access === undefined) {
    delete merged.participant_access;
  }
  return merged;
}

/**
 * Builds an end-to-end offline harness wiring:
 *   - REAL lib/meetings/queries.ts -> mapDbRowToMeeting (so decision/route.ts:56 exercises
 *     the actual display mapper, proving decideGuestRequest does NOT rely on it!)
 *   - REAL lib/meetings/guest-decision-core.ts
 *   - REAL lib/meetings/guest-requests.ts
 *   - REAL app/api/meetings/guest/decision/route.ts
 *   - REAL lib/meetings/sfu.ts
 */
function createApprovalHarness({
  meetingRows = [],
  personnel = [{ id: 'pers_fac_1', user_id: 'uid_fac_1', tenant_id: TENANT_A, employment_status: 'active' }],
  cohorts = [{ id: 'coh_1', lead_facilitator_id: 'pers_fac_1', tenant_id: TENANT_A }],
  session = { user: { id: 'uid_sa_a' }, role: 'Super Admin', tenantId: TENANT_A },
  simulateMeetingQueryError = null,
  simulateMeetingQueryThrow = false,
  simulateMeetingMissingInLoad = false,
  simulateMeetingRawOverride = null,
} = {}) {
  const rows = meetingRows.map((r) => ({ ...r }));
  const guestRows = [];
  let tokenMintCalls = 0;
  let guestUpdateCalls = 0;
  let meetingUpdateCalls = 0;
  let participantRegCalls = 0;
  const meetingQueryLog = [];
  const requestQueryLog = [];
  const sessionRef = { current: session };

  const realQueries = loadTsModule('lib/meetings/queries.ts', {
    '@/lib/supabase/server': {},
    '@/lib/auth/server': {},
  });
  const realDecisionCore = loadTsModule('lib/meetings/guest-decision-core.ts', {});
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
                meetingQueryLog.push({ filters: { ...filters }, requireNotDeleted, selectedCols });
                if (simulateMeetingQueryThrow) {
                  throw new Error('simulated_supabase_socket_reset');
                }
                if (simulateMeetingQueryError) {
                  return { data: null, error: simulateMeetingQueryError };
                }
                if (simulateMeetingMissingInLoad) {
                  return { data: null, error: null };
                }
                if (simulateMeetingRawOverride) {
                  return { data: simulateMeetingRawOverride, error: null };
                }
                const hit = rows.find((row) => {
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
          select: () => {
            const filters = {};
            const chain = {
              eq: (k, v) => {
                filters[k] = v;
                return chain;
              },
              maybeSingle: async () => {
                requestQueryLog.push({ filters: { ...filters } });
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
                  guestUpdateCalls++;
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

  // Deliberately pass DB rows through REAL mapDbRowToMeeting in getMeetingById (mirroring production queries.ts!)
  const getMeetingByIdUsingRealDisplayMapper = async (identifier) => {
    const s = sessionRef.current;
    const hit = rows.find(
      (r) => !r.deleted_at && (!s || r.tenant_id === s.tenantId) && (r.id === identifier || r.public_id === identifier)
    );
    if (!hit) return { data: null, error: null };
    return { data: realQueries.mapDbRowToMeeting(hit), error: null };
  };

  const realGuestSvc = loadTsModule('lib/meetings/guest-requests.ts', {
    '@/lib/supabase/server': {
      createServerClient: async () => makeSupabase(),
      createSupabaseServiceClient: () => makeSupabase(),
    },
    '@/lib/meetings/sfu': { getSFUService: () => sfuWrapper },
  });

  const decisionRoute = loadTsModule('app/api/meetings/guest/decision/route.ts', {
    '@/lib/auth/server': { getAuthoritativeSession: async () => sessionRef.current },
    '@/lib/meetings/queries': { getMeetingById: getMeetingByIdUsingRealDisplayMapper },
    '@/lib/meetings/guest-requests': realGuestSvc,
    '@/lib/meetings/recording-service': {
      registerMeetingParticipant: async () => {
        participantRegCalls++;
        return { canPublish: true, requiresConsent: false };
      },
    },
  });

  async function seedPendingRequest(row, overrides = {}) {
    const created = await realGuestSvc.createGuestRequest({
      tenantId: row.tenant_id,
      meetingId: row.id,
      meetingPublicId: row.public_id,
      guestName: 'Test Guest',
      guestEmail: 'guest@partner.org',
    });
    if (overrides.expiresAt) {
      const rec = guestRows.find((g) => g.id === created.requestId);
      if (rec) rec.expires_at = overrides.expiresAt;
    }
    return created;
  }

  return {
    rows,
    guestRows,
    sessionRef,
    meetingQueryLog,
    requestQueryLog,
    realQueries,
    realDecisionCore,
    realGuestSvc,
    decisionRoute,
    seedPendingRequest,
    stats: () => ({ tokenMintCalls, guestUpdateCalls, meetingUpdateCalls, participantRegCalls }),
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
    mod,
    ssrHtml,
    findForms: () => walk(latestTree, (el) => el.type === 'form'),
    findInputs: () => walk(latestTree, (el) => el.type === 'input'),
  };
}

async function run() {
  console.log('========================================================================');
  console.log(' CLASPTEK PHASE 2B.6.79 (AUTH-39B) — F-39A-01 & F-39A-02 REGRESSION SUITE');
  console.log('========================================================================');

  // ---------------------------------------------------------------------------
  // A. DATABASE STATUS PRESERVATION (DS01 - DS09)
  // ---------------------------------------------------------------------------
  console.log('\n[1] Database Status Preservation — Display Mapper vs Authoritative Approval Mapper (DS01 - DS09)');
  {
    const h = createApprovalHarness();
    const cases = [
      { id: 'DS01-SCHEDULED', raw: 'SCHEDULED', expectRaw: 'SCHEDULED', expectEligible: true, expectDisplay: 'SCHEDULED' },
      { id: 'DS02-LIVE', raw: 'LIVE', expectRaw: 'LIVE', expectEligible: true, expectDisplay: 'LIVE' },
      { id: 'DS03-COMPLETED', raw: 'COMPLETED', expectRaw: 'COMPLETED', expectEligible: false, expectDisplay: 'COMPLETED' },
      { id: 'DS04-CANCELLED', raw: 'CANCELLED', expectRaw: 'CANCELLED', expectEligible: false, expectDisplay: 'CANCELLED' },
      { id: 'DS05-LEGACY-ENDED', raw: 'ENDED', expectRaw: 'ENDED', expectEligible: false, expectDisplay: 'COMPLETED' },
      { id: 'DS06-NULL-STATUS', raw: null, expectRaw: null, expectEligible: false, expectDisplay: 'SCHEDULED' },
      { id: 'DS07-EMPTY-STATUS', raw: '', expectRaw: '', expectEligible: false, expectDisplay: 'SCHEDULED' },
      { id: 'DS08-WHITESPACE-STATUS', raw: '   ', expectRaw: '   ', expectEligible: false, expectDisplay: 'SCHEDULED' },
      { id: 'DS09-UNKNOWN-STATUS', raw: 'ARCHIVED', expectRaw: 'ARCHIVED', expectEligible: false, expectDisplay: 'SCHEDULED' },
    ];

    for (const c of cases) {
      const dbRow = makeDbMeetingRow({ status: c.raw });
      const displayMapped = h.realQueries.mapDbRowToMeeting(dbRow);
      const approvalMapped = h.realDecisionCore.mapDbRowToGuestDecisionMeeting(dbRow);
      const eligible = h.realDecisionCore.isApprovalEligibleMeetingStatus(approvalMapped && approvalMapped.status);
      assert(
        c.id,
        `Raw DB status ${JSON.stringify(c.raw)} -> display=${c.expectDisplay}, approval=${JSON.stringify(c.expectRaw)}, eligible=${c.expectEligible}`,
        displayMapped.status === c.expectDisplay &&
          approvalMapped !== null &&
          approvalMapped.status === c.expectRaw &&
          eligible === c.expectEligible,
        `display=${displayMapped.status} approval=${JSON.stringify(approvalMapped && approvalMapped.status)} eligible=${eligible}`
      );
    }
  }

  // ---------------------------------------------------------------------------
  // B. APPROVE LIFECYCLE MATRIX VIA REAL POST /api/meetings/guest/decision (AL01 - AL09)
  // ---------------------------------------------------------------------------
  console.log('\n[2] APPROVE Lifecycle Matrix — Real Decision Route & DB-Shaped Rows (AL01 - AL09)');
  {
    const lifecycleCases = [
      { id: 'AL01-APPROVE-SCHEDULED', status: 'SCHEDULED', allow: true },
      { id: 'AL02-APPROVE-LIVE', status: 'LIVE', allow: true },
      { id: 'AL03-APPROVE-COMPLETED-REJECT', status: 'COMPLETED', allow: false },
      { id: 'AL04-APPROVE-CANCELLED-REJECT', status: 'CANCELLED', allow: false },
      { id: 'AL05-APPROVE-ENDED-REJECT', status: 'ENDED', allow: false },
      { id: 'AL06-APPROVE-NULL-REJECT', status: null, allow: false },
      { id: 'AL07-APPROVE-EMPTY-REJECT', status: '', allow: false },
      { id: 'AL08-APPROVE-WHITESPACE-REJECT', status: '   ', allow: false },
      { id: 'AL09-APPROVE-UNKNOWN-REJECT', status: 'ARCHIVED', allow: false },
    ];

    for (const c of lifecycleCases) {
      const row = makeDbMeetingRow({ id: `mtg_${c.id}`, public_id: `pub-${c.id.toLowerCase()}`, status: c.status });
      const h = createApprovalHarness({ meetingRows: [row] });
      const req = await h.seedPendingRequest(row);
      const res = await h.decisionRoute.POST({
        json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }),
      });
      const st = h.stats();
      const dbReq = h.guestRows.find((g) => g.id === req.requestId);

      if (c.allow) {
        const jwt = verifyHs256Jwt(dbReq.livekit_token, LK_SECRET);
        assert(
          c.id,
          `DB status ${JSON.stringify(c.status)} APPROVE succeeds (200 APPROVED) and mints valid HS256 GUEST JWT`,
          res.status === 200 &&
            res.body.status === 'APPROVED' &&
            st.tokenMintCalls === 1 &&
            st.guestUpdateCalls === 1 &&
            st.meetingUpdateCalls === 0 &&
            dbReq.status === 'APPROVED' &&
            jwt.valid === true &&
            jwt.payload.video.roomAdmin === false,
          `http=${res.status} body=${JSON.stringify(res.body)} stats=${JSON.stringify(st)}`
        );
      } else {
        assert(
          c.id,
          `DB status ${JSON.stringify(c.status)} APPROVE fails closed (400 MEETING_CLOSED) with 0 tokens, 0 DB updates, 0 participant regs, row stays PENDING`,
          res.status === 400 &&
            res.body.error === 'MEETING_CLOSED' &&
            st.tokenMintCalls === 0 &&
            st.guestUpdateCalls === 0 &&
            st.meetingUpdateCalls === 0 &&
            st.participantRegCalls === 0 &&
            dbReq.status === 'PENDING' &&
            dbReq.livekit_token === null,
          `http=${res.status} body=${JSON.stringify(res.body)} stats=${JSON.stringify(st)} rowStatus=${dbReq.status}`
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // C. APPROVE PARTICIPANT-ACCESS MATRIX & SPOOF / PROVIDER DEFENSE (AA01 - AA08)
  // ---------------------------------------------------------------------------
  console.log('\n[3] APPROVE Participant-Access Matrix & Client Override Defense (AA01 - AA08)');
  {
    const accessCases = [
      { id: 'AA01-ACCESS-PUBLIC-TOKEN-ALLOW', access: 'PUBLIC_TOKEN', allow: true },
      { id: 'AA02-ACCESS-COHORT-ONLY-REJECT', access: 'COHORT_ONLY', allow: false },
      { id: 'AA03-ACCESS-ALL-STUDENTS-REJECT', access: 'ALL_STUDENTS', allow: false },
      { id: 'AA04-ACCESS-NULL-REJECT', access: null, allow: false },
      { id: 'AA05-ACCESS-MISSING-REJECT', access: undefined, allow: false },
      { id: 'AA06-ACCESS-UNKNOWN-REJECT', access: 'public_token', allow: false },
    ];

    for (const c of accessCases) {
      const row = makeDbMeetingRow({
        id: `mtg_${c.id}`,
        public_id: `pub-${c.id.toLowerCase()}`,
        status: 'LIVE',
        participant_access: c.access,
      });
      const h = createApprovalHarness({ meetingRows: [row] });
      const req = await h.seedPendingRequest(row);
      const res = await h.decisionRoute.POST({
        json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }),
      });
      const st = h.stats();
      const dbReq = h.guestRows.find((g) => g.id === req.requestId);

      if (c.allow) {
        assert(
          c.id,
          'DB participant_access PUBLIC_TOKEN allows APPROVE (200 APPROVED)',
          res.status === 200 && res.body.status === 'APPROVED' && st.tokenMintCalls === 1,
          `http=${res.status}`
        );
      } else {
        assert(
          c.id,
          `DB participant_access ${String(c.access)} rejects APPROVE (403 GUEST_ACCESS_DISABLED) with 0 tokens, 0 DB updates, row stays PENDING`,
          res.status === 403 &&
            res.body.error === 'GUEST_ACCESS_DISABLED' &&
            st.tokenMintCalls === 0 &&
            st.guestUpdateCalls === 0 &&
            st.meetingUpdateCalls === 0 &&
            st.participantRegCalls === 0 &&
            dbReq.status === 'PENDING' &&
            dbReq.livekit_token === null,
          `http=${res.status} err=${res.body?.error} stats=${JSON.stringify(st)}`
        );
      }
    }

    // AA07: Client-supplied status / participantAccess / participant_access cannot override DB
    {
      const rowNullStatus = makeDbMeetingRow({ id: 'mtg_spoof_1', public_id: 'pub-spoof-1', status: null, participant_access: 'PUBLIC_TOKEN' });
      const rowCohort = makeDbMeetingRow({ id: 'mtg_spoof_2', public_id: 'pub-spoof-2', status: 'LIVE', participant_access: 'COHORT_ONLY' });
      const h = createApprovalHarness({ meetingRows: [rowNullStatus, rowCohort] });
      const req1 = await h.seedPendingRequest(rowNullStatus);
      const req2 = await h.seedPendingRequest(rowCohort);

      const r1 = await h.decisionRoute.POST({
        json: async () => ({
          requestId: req1.requestId,
          decision: 'APPROVE',
          publicId: rowNullStatus.public_id,
          status: 'LIVE',
          meetingStatus: 'LIVE',
          participantAccess: 'PUBLIC_TOKEN',
        }),
      });
      const r2 = await h.decisionRoute.POST({
        json: async () => ({
          requestId: req2.requestId,
          decision: 'APPROVE',
          publicId: rowCohort.public_id,
          participantAccess: 'PUBLIC_TOKEN',
          participant_access: 'PUBLIC_TOKEN',
          status: 'LIVE',
        }),
      });
      const st = h.stats();
      assert(
        'AA07-CLIENT-OVERRIDE-IGNORED',
        'Client-supplied status/participantAccess cannot override DB NULL status (400) or COHORT_ONLY (403) with 0 side effects',
        r1.status === 400 &&
          r1.body.error === 'MEETING_CLOSED' &&
          r2.status === 403 &&
          r2.body.error === 'GUEST_ACCESS_DISABLED' &&
          st.tokenMintCalls === 0 &&
          st.guestUpdateCalls === 0,
        `r1=${r1.status}/${r1.body?.error} r2=${r2.status}/${r2.body?.error}`
      );
    }

    // AA08: DEC-63-01 Option A preserved (google_meet rejected with 400 INVALID_PROVIDER)
    {
      const rowGm = makeDbMeetingRow({ id: 'mtg_gm_1', public_id: 'pub-gm-1', status: 'LIVE', participant_access: 'PUBLIC_TOKEN', provider: 'google_meet' });
      const h = createApprovalHarness({ meetingRows: [rowGm] });
      const req = await h.seedPendingRequest(rowGm);
      const res = await h.decisionRoute.POST({
        json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: rowGm.public_id }),
      });
      const st = h.stats();
      assert(
        'AA08-DEC6301-GOOGLE-MEET-INVALID-PROVIDER',
        'DEC-63-01 Option A preserved: Google Meet APPROVE fails closed (400 INVALID_PROVIDER) with 0 tokens & 0 DB updates',
        res.status === 400 &&
          res.body.error === 'INVALID_PROVIDER' &&
          st.tokenMintCalls === 0 &&
          st.guestUpdateCalls === 0,
        `http=${res.status} err=${res.body?.error}`
      );
    }
  }

  // ---------------------------------------------------------------------------
  // D. REJECT AND REVOKE ACROSS ALL LIFECYCLE & DOWNGRADED STATES (RR01 - RR09)
  // ---------------------------------------------------------------------------
  console.log('\n[4] REJECT & REVOKE Preservation Across Lifecycle & Downgraded States (RR01 - RR09)');
  {
    const revokeLifecycleCases = [
      { id: 'RR01-REVOKE-SCHEDULED', nextStatus: 'SCHEDULED' },
      { id: 'RR02-REVOKE-LIVE', nextStatus: 'LIVE' },
      { id: 'RR03-REVOKE-COMPLETED', nextStatus: 'COMPLETED' },
      { id: 'RR04-REVOKE-CANCELLED', nextStatus: 'CANCELLED' },
      { id: 'RR05-REVOKE-LEGACY-ENDED', nextStatus: 'ENDED' },
      { id: 'RR06-REVOKE-NULL-AND-UNKNOWN', nextStatus: null, alsoUnknown: 'CORRUPT_STATUS' },
    ];

    for (const c of revokeLifecycleCases) {
      const row = makeDbMeetingRow({ id: `mtg_${c.id}`, public_id: `pub-${c.id.toLowerCase()}`, status: 'LIVE', participant_access: 'PUBLIC_TOKEN' });
      const h = createApprovalHarness({ meetingRows: [row] });
      const req = await h.seedPendingRequest(row);
      // First approve while LIVE + PUBLIC_TOKEN
      const appRes = await h.decisionRoute.POST({
        json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }),
      });
      // Transition DB meeting row to target status before REVOKE
      h.rows[0].status = c.nextStatus;
      const mintsBeforeRevoke = h.stats().tokenMintCalls;
      const revRes = await h.decisionRoute.POST({
        json: async () => ({ requestId: req.requestId, decision: 'REVOKE', publicId: row.public_id }),
      });
      const dbReq = h.guestRows.find((g) => g.id === req.requestId);

      let unknownOk = true;
      if (c.alsoUnknown) {
        h.rows[0].status = 'LIVE';
        const req2 = await h.seedPendingRequest(row);
        await h.decisionRoute.POST({ json: async () => ({ requestId: req2.requestId, decision: 'APPROVE', publicId: row.public_id }) });
        h.rows[0].status = c.alsoUnknown;
        const rev2 = await h.decisionRoute.POST({ json: async () => ({ requestId: req2.requestId, decision: 'REVOKE', publicId: row.public_id }) });
        const dbReq2 = h.guestRows.find((g) => g.id === req2.requestId);
        unknownOk = rev2.status === 200 && rev2.body.status === 'REVOKED' && dbReq2.livekit_token === null;
      }

      assert(
        c.id,
        `REVOKE succeeds (200 REVOKED, token cleared, 0 new mints) when meeting status is ${JSON.stringify(c.nextStatus)}${c.alsoUnknown ? ` and ${JSON.stringify(c.alsoUnknown)}` : ''}`,
        appRes.status === 200 &&
          revRes.status === 200 &&
          revRes.body.status === 'REVOKED' &&
          revRes.body.revocationScope === 'DB_TOKEN_CLEARED_AND_TERMINAL_ONLY' &&
          dbReq.status === 'REVOKED' &&
          dbReq.livekit_token === null &&
          h.stats().tokenMintCalls === mintsBeforeRevoke + (c.alsoUnknown ? 1 : 0) &&
          unknownOk,
        `rev=${revRes.status}/${revRes.body?.status} tok=${dbReq.livekit_token}`
      );
    }

    // RR07: REVOKE succeeds on downgraded participant_access (COHORT_ONLY, ALL_STUDENTS, null)
    {
      let allOk = true;
      for (const downgraded of ['COHORT_ONLY', 'ALL_STUDENTS', null]) {
        const row = makeDbMeetingRow({ id: `mtg_dg_${String(downgraded)}`, public_id: `pub-dg-${String(downgraded)}`, status: 'LIVE', participant_access: 'PUBLIC_TOKEN' });
        const h = createApprovalHarness({ meetingRows: [row] });
        const req = await h.seedPendingRequest(row);
        await h.decisionRoute.POST({ json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }) });
        h.rows[0].participant_access = downgraded;
        const rev = await h.decisionRoute.POST({ json: async () => ({ requestId: req.requestId, decision: 'REVOKE', publicId: row.public_id }) });
        const dbReq = h.guestRows.find((g) => g.id === req.requestId);
        if (rev.status !== 200 || rev.body.status !== 'REVOKED' || dbReq.livekit_token !== null) {
          allOk = false;
        }
      }
      assert(
        'RR07-REVOKE-DOWNGRADED-ACCESS',
        'REVOKE succeeds and clears stored LiveKit token when meeting is downgraded to COHORT_ONLY, ALL_STUDENTS, or NULL',
        allOk
      );
    }

    // RR08: REJECT succeeds on PENDING requests across closed/invalid statuses and downgraded COHORT_ONLY
    {
      let allRejectOk = true;
      const combos = [
        { status: 'SCHEDULED', access: 'PUBLIC_TOKEN' },
        { status: 'COMPLETED', access: 'PUBLIC_TOKEN' },
        { status: 'ENDED', access: 'PUBLIC_TOKEN' },
        { status: null, access: 'PUBLIC_TOKEN' },
        { status: 'UNKNOWN_STATE', access: 'PUBLIC_TOKEN' },
        { status: 'LIVE', access: 'COHORT_ONLY' },
      ];
      for (let i = 0; i < combos.length; i++) {
        const row = makeDbMeetingRow({ id: `mtg_rej_${i}`, public_id: `pub-rej-${i}`, status: combos[i].status, participant_access: combos[i].access });
        const h = createApprovalHarness({ meetingRows: [row] });
        const req = await h.seedPendingRequest(row);
        const rej = await h.decisionRoute.POST({ json: async () => ({ requestId: req.requestId, decision: 'REJECT', publicId: row.public_id }) });
        if (rej.status !== 200 || rej.body.status !== 'REJECTED' || h.stats().tokenMintCalls !== 0) {
          allRejectOk = false;
        }
      }
      assert(
        'RR08-REJECT-PRESERVED-ALL-STATES',
        'REJECT succeeds (200 REJECTED, 0 token mints) across SCHEDULED, COMPLETED, ENDED, NULL, UNKNOWN, and downgraded COHORT_ONLY',
        allRejectOk
      );
    }

    // RR09: RBAC, tenant isolation, expiry, and terminal FSM checks remain intact
    {
      const row = makeDbMeetingRow({ id: 'mtg_rbac_1', public_id: 'pub-rbac-1', status: 'LIVE', participant_access: 'PUBLIC_TOKEN' });
      const h = createApprovalHarness({ meetingRows: [row] });
      const req = await h.seedPendingRequest(row);
      const reqExp = await h.seedPendingRequest(row, { expiresAt: '2020-01-01T00:00:00Z' });

      h.sessionRef.current = { user: { id: 'uid_fm' }, role: 'Finance Manager', tenantId: TENANT_A };
      const rFm = await h.decisionRoute.POST({ json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }) });

      h.sessionRef.current = { user: { id: 'uid_staff' }, role: 'Staff', tenantId: TENANT_A };
      const rStaff = await h.decisionRoute.POST({ json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }) });

      h.sessionRef.current = { user: { id: 'uid_sa_b' }, role: 'Super Admin', tenantId: TENANT_B };
      const rCross = await h.decisionRoute.POST({ json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }) });

      h.sessionRef.current = { user: { id: 'uid_sa_a' }, role: 'Super Admin', tenantId: TENANT_A };
      const rExp = await h.decisionRoute.POST({ json: async () => ({ requestId: reqExp.requestId, decision: 'APPROVE', publicId: row.public_id }) });
      await h.decisionRoute.POST({ json: async () => ({ requestId: req.requestId, decision: 'REJECT', publicId: row.public_id }) });
      const rReplay = await h.decisionRoute.POST({ json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }) });

      assert(
        'RR09-RBAC-TENANT-EXPIRY-FSM-INTACT',
        'Finance Manager (403), Staff (403), cross-tenant Super Admin (404), expired request (400 EXPIRED), and rejected replay (409 INVALID_TRANSITION) remain strictly enforced',
        rFm.status === 403 &&
          rStaff.status === 403 &&
          rCross.status === 404 &&
          rExp.status === 400 &&
          rExp.body.error === 'EXPIRED' &&
          rReplay.status === 409 &&
          rReplay.body.error === 'INVALID_TRANSITION' &&
          h.stats().tokenMintCalls === 0,
        `fm=${rFm.status} staff=${rStaff.status} cross=${rCross.status} exp=${rExp.status}/${rExp.body?.error} replay=${rReplay.status}/${rReplay.body?.error}`
      );
    }
  }

  // ---------------------------------------------------------------------------
  // E. CLIENT SUBMISSION GUARD RUNTIME VERIFICATION (CG01 - CG03)
  // ---------------------------------------------------------------------------
  console.log('\n[5] Client Submission Guard Runtime Verification — MeetLandingClient.tsx (CG01 - CG03)');
  {
    const baseMeeting = {
      publicId: 'pub-ui-1',
      title: 'Clasptek Live Classroom',
      status: 'LIVE',
      provider: 'livekit',
      participantAccess: 'PUBLIC_TOKEN',
      scheduledStart: '2026-12-01T10:00:00Z',
      scheduledEnd: '2026-12-01T11:00:00Z',
    };

    const ineligibleMeetings = [
      { label: 'COHORT_ONLY', m: { ...baseMeeting, participantAccess: 'COHORT_ONLY' } },
      { label: 'ALL_STUDENTS', m: { ...baseMeeting, participantAccess: 'ALL_STUDENTS' } },
      { label: 'NULL_ACCESS', m: { ...baseMeeting, participantAccess: null } },
      { label: 'MISSING_ACCESS', m: { ...baseMeeting, participantAccess: undefined } },
      { label: 'UNKNOWN_ACCESS', m: { ...baseMeeting, participantAccess: 'CUSTOM' } },
      { label: 'COMPLETED', m: { ...baseMeeting, status: 'COMPLETED' } },
      { label: 'CANCELLED', m: { ...baseMeeting, status: 'CANCELLED' } },
      { label: 'LEGACY_ENDED', m: { ...baseMeeting, status: 'ENDED' } },
      { label: 'NULL_STATUS', m: { ...baseMeeting, status: null } },
      { label: 'EMPTY_STATUS', m: { ...baseMeeting, status: '' } },
      { label: 'WHITESPACE_STATUS', m: { ...baseMeeting, status: '   ' } },
      { label: 'UNKNOWN_STATUS', m: { ...baseMeeting, status: 'DRAFT' } },
      { label: 'GOOGLE_MEET', m: { ...baseMeeting, provider: 'google_meet' } },
      { label: 'BLANK_PUBLIC_ID', m: { ...baseMeeting, publicId: '' } },
    ];

    // CG01: Rendered component omits <form> for all 14 ineligible states
    let renderFetchCalls = 0;
    const origFetch = global.fetch;
    global.fetch = async () => {
      renderFetchCalls++;
      return { ok: true, json: async () => ({}) };
    };
    let allHidden = true;
    let failedLabel = '';
    try {
      for (const item of ineligibleMeetings) {
        const r = createMeetLandingClientRunner({ meeting: item.m, currentUser: null });
        if (r.findForms().length !== 0) {
          allHidden = false;
          failedLabel = item.label;
          break;
        }
      }
    } finally {
      global.fetch = origFetch;
    }
    assert(
      'CG01-CLIENT-RENDER-OMITS-FORM-ALL-INELIGIBLE',
      'MeetLandingClient omits guest <form> across all 14 ineligible access/status/provider configurations with 0 fetch calls',
      allHidden && renderFetchCalls === 0,
      `failedLabel=${failedLabel} fetchCalls=${renderFetchCalls}`
    );

    // CG02: Direct runtime execution of production executeGuestRequestSubmission (invoked by handleGuestSubmit)
    const clientMod = loadTsModule('app/meet/[id]/MeetLandingClient.tsx', {
      react: React,
      '@/components/meetings/LiveMeetingRoom': { LiveMeetingRoom: () => null },
    });
    let handlerFetchCalls = 0;
    const spyFetch = async () => {
      handlerFetchCalls++;
      return { ok: true, json: async () => ({ success: true, requestId: 'bad', requestToken: 'bad' }) };
    };
    let allBlocked = true;
    let blockedFail = '';
    for (const item of [...ineligibleMeetings, { label: 'NULL_MEETING', m: null }]) {
      const outcome = await clientMod.executeGuestRequestSubmission({
        meeting: item.m,
        guestName: 'Blocked Guest',
        guestEmail: 'blocked@partner.org',
        fetchImpl: spyFetch,
      });
      if (outcome.submitted !== false || !outcome.errorMessage) {
        allBlocked = false;
        blockedFail = item.label;
        break;
      }
    }
    assert(
      'CG02-CLIENT-HANDLER-RUNTIME-GUARD-ZERO-FETCH',
      'Direct runtime invocation of MeetLandingClient executeGuestRequestSubmission blocks all 15 ineligible meeting states with submitted=false, errorMessage, and 0 fetch calls',
      allBlocked && handlerFetchCalls === 0,
      `blockedFail=${blockedFail} handlerFetchCalls=${handlerFetchCalls}`
    );

    // CG03: Interactive handleGuestSubmit submits cleanly on eligible SCHEDULED & LIVE PUBLIC_TOKEN meetings
    let okFetchCalls = 0;
    const dispatched = [];
    global.fetch = async (url, init) => {
      okFetchCalls++;
      dispatched.push({ url: String(url), body: JSON.parse(init.body) });
      return {
        ok: true,
        json: async () => ({ success: true, requestId: `greq_ok_${okFetchCalls}`, requestToken: 'b'.repeat(64) }),
      };
    };
    try {
      for (const st of ['SCHEDULED', 'LIVE']) {
        const ui = createMeetLandingClientRunner({ meeting: { ...baseMeeting, status: st }, currentUser: null });
        const inputs = ui.findInputs();
        inputs[0].props.onChange({ target: { value: `Guest ${st}` } });
        inputs[1].props.onChange({ target: { value: `${st.toLowerCase()}@partner.org` } });
        await ui.findForms()[0].props.onSubmit({ preventDefault: () => {} });
      }
    } finally {
      global.fetch = origFetch;
    }
    assert(
      'CG03-CLIENT-ELIGIBLE-SUBMIT-PRESERVED',
      'Interactive MeetLandingClient handleGuestSubmit succeeds for eligible SCHEDULED and LIVE PUBLIC_TOKEN meetings (2 POSTs to /api/meetings/guest/request)',
      okFetchCalls === 2 &&
        dispatched[0].url === '/api/meetings/guest/request' &&
        dispatched[0].body.publicId === 'pub-ui-1' &&
        dispatched[1].url === '/api/meetings/guest/request' &&
        dispatched[1].body.guestName === 'Guest LIVE',
      `okFetchCalls=${okFetchCalls}`
    );
  }

  // ---------------------------------------------------------------------------
  // F. F-39C-01: AUTHORITATIVE MEETING IDENTITY BINDING (ID01 - ID07)
  // ---------------------------------------------------------------------------
  console.log('\n[6] F-39C-01 — Authoritative Meeting UUID, Public ID & Tenant Identity Binding (ID01 - ID07)');
  {
    // ID01: Exact matching meeting UUID, publicId, and tenantId succeeds
    {
      const row = makeDbMeetingRow({
        id: '11111111-aaaa-4aaa-8aaa-111111111111',
        public_id: 'pub-id-exact',
        status: 'LIVE',
        participant_access: 'PUBLIC_TOKEN',
      });
      const h = createApprovalHarness({ meetingRows: [row] });
      const req = await h.seedPendingRequest(row);
      const res = await h.decisionRoute.POST({
        json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }),
      });
      assert(
        'ID01-EXACT-UUID-AND-PUBLIC-ID-MATCH',
        'Exact matching meeting UUID, publicId, and tenantId succeeds (200 APPROVED)',
        res.status === 200 && res.body.status === 'APPROVED' && h.stats().tokenMintCalls === 1,
        `http=${res.status}`
      );
    }

    // ID02: Mismatched actualMeeting.id vs record.meetingId rejected across APPROVE, REJECT, and REVOKE
    {
      const row = makeDbMeetingRow({
        id: '22222222-bbbb-4bbb-8bbb-222222222222',
        public_id: 'pub-id-mismatch',
        status: 'LIVE',
        participant_access: 'PUBLIC_TOKEN',
      });
      const h = createApprovalHarness({ meetingRows: [row] });
      const reqApprove = await h.seedPendingRequest(row);
      const reqReject = await h.seedPendingRequest(row);
      const reqRevoke = await h.seedPendingRequest(row);
      // Mark reqRevoke APPROVED while UUIDs match, then simulate reassigned public_id pointing to a different meeting UUID
      h.guestRows.find((g) => g.id === reqRevoke.requestId).status = 'APPROVED';
      h.guestRows.find((g) => g.id === reqRevoke.requestId).livekit_token = 'existing_token';
      h.rows[0].id = '99999999-ffff-4fff-8fff-999999999999';

      const rApp = await h.decisionRoute.POST({
        json: async () => ({ requestId: reqApprove.requestId, decision: 'APPROVE', publicId: row.public_id }),
      });
      const rRej = await h.decisionRoute.POST({
        json: async () => ({ requestId: reqReject.requestId, decision: 'REJECT', publicId: row.public_id }),
      });
      const rRev = await h.decisionRoute.POST({
        json: async () => ({ requestId: reqRevoke.requestId, decision: 'REVOKE', publicId: row.public_id }),
      });
      const st = h.stats();
      assert(
        'ID02-MISMATCHED-MEETING-UUID-REJECTED',
        'Mismatched actualMeeting.id vs record.meetingId fails closed (403 FORBIDDEN) for APPROVE, REJECT, and REVOKE with 0 tokens & 0 DB updates',
        rApp.status === 403 &&
          rApp.body.error === 'FORBIDDEN' &&
          rRej.status === 403 &&
          rRej.body.error === 'FORBIDDEN' &&
          rRev.status === 403 &&
          rRev.body.error === 'FORBIDDEN' &&
          st.tokenMintCalls === 0 &&
          st.guestUpdateCalls === 0,
        `app=${rApp.status} rej=${rRej.status} rev=${rRev.status} stats=${JSON.stringify(st)}`
      );
    }

    // ID03: Mismatched publicId (caller vs record AND actualMeeting vs record) rejected with 0 side effects
    {
      const rowA = makeDbMeetingRow({ id: 'mtg_pub_a', public_id: 'pub-match-a', status: 'LIVE', participant_access: 'PUBLIC_TOKEN' });
      const rowB = makeDbMeetingRow({ id: 'mtg_pub_b', public_id: 'pub-match-b', status: 'LIVE', participant_access: 'PUBLIC_TOKEN' });
      const h = createApprovalHarness({ meetingRows: [rowA, rowB] });
      const reqA = await h.seedPendingRequest(rowA);
      // Caller attempts to decide reqA (belongs to pub-match-a) using pub-match-b
      const rCrossPub = await h.decisionRoute.POST({
        json: async () => ({ requestId: reqA.requestId, decision: 'APPROVE', publicId: 'pub-match-b' }),
      });
      // Direct core test: actualMeeting.publicId mismatches record.meetingPublicId
      let coreMints = 0;
      let corePersists = 0;
      const rCorePub = await h.realDecisionCore.executeGuestDecisionInternal(
        { requestId: reqA.requestId, decision: 'APPROVE', deciderUserId: 'uid_sa_a', deciderRole: 'Super Admin', tenantId: TENANT_A, meetingPublicId: 'pub-match-a' },
        {
          loadRequest: async () => ({ ok: true, data: { id: reqA.requestId, tenantId: TENANT_A, meetingId: 'mtg_pub_a', meetingPublicId: 'pub-match-a', guestName: 'G', guestEmail: 'g@x.org', status: 'PENDING', requestToken: 't', requestedAt: '2026-11-30T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } }),
          loadMeeting: async () => ({ ok: true, data: { id: 'mtg_pub_a', tenantId: TENANT_A, publicId: 'pub-DIFFERENT', participantAccess: 'PUBLIC_TOKEN', status: 'LIVE', sfuProvider: 'livekit' } }),
          isFacilitatorAssignedToMeeting: async () => ({ ok: true, data: true }),
          generateGuestToken: async () => { coreMints++; return { token: 't', serverUrl: 'wss://lk' }; },
          persistDecision: async () => { corePersists++; return { ok: true, persistedStatus: 'APPROVED' }; },
        }
      );
      assert(
        'ID03-MISMATCHED-PUBLIC-ID-REJECTED',
        'Mismatched publicId (cross-meeting route call & mismatched actualMeeting.publicId) fails closed (403 FORBIDDEN) with 0 side effects',
        rCrossPub.status === 403 &&
          rCrossPub.body.error === 'FORBIDDEN' &&
          h.stats().tokenMintCalls === 0 &&
          h.stats().guestUpdateCalls === 0 &&
          rCorePub.success === false &&
          rCorePub.status === 'FORBIDDEN' &&
          coreMints === 0 &&
          corePersists === 0,
        `route=${rCrossPub.status} core=${rCorePub.status}`
      );
    }

    // ID04: Mismatched tenantId rejected with 0 side effects
    {
      const row = makeDbMeetingRow({ id: 'mtg_ten_a_id', public_id: 'pub-ten-check', tenant_id: TENANT_A });
      const h = createApprovalHarness({ meetingRows: [row] });
      const req = await h.seedPendingRequest(row);
      const rCore = await h.realGuestSvc.decideGuestRequest({
        requestId: req.requestId,
        decision: 'APPROVE',
        deciderUserId: 'uid_sa_b',
        deciderRole: 'Super Admin',
        tenantId: TENANT_B,
        meetingPublicId: row.public_id,
      });
      assert(
        'ID04-MISMATCHED-TENANT-REJECTED',
        'Cross-tenant decideGuestRequest cannot access Tenant A request or query Tenant A meeting (NOT_FOUND, 0 meeting queries, 0 side effects)',
        rCore.success === false &&
          rCore.status === 'NOT_FOUND' &&
          h.meetingQueryLog.length === 0 &&
          h.stats().tokenMintCalls === 0 &&
          h.stats().guestUpdateCalls === 0,
        `status=${rCore.status} mtgQueries=${h.meetingQueryLog.length}`
      );
    }

    // ID05: Missing/blank actualMeeting.id fails closed with 0 side effects
    {
      const h = createApprovalHarness();
      let mints = 0;
      let persists = 0;
      const rBlankMtgId = await h.realDecisionCore.executeGuestDecisionInternal(
        { requestId: 'greq_1', decision: 'APPROVE', deciderUserId: 'uid_sa_a', deciderRole: 'Super Admin', tenantId: TENANT_A, meetingPublicId: 'pub-1' },
        {
          loadRequest: async () => ({ ok: true, data: { id: 'greq_1', tenantId: TENANT_A, meetingId: 'mtg_1', meetingPublicId: 'pub-1', guestName: 'G', guestEmail: 'g@x.org', status: 'PENDING', requestToken: 't', requestedAt: '2026-11-30T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } }),
          loadMeeting: async () => ({ ok: true, data: { id: '   ', tenantId: TENANT_A, publicId: 'pub-1', participantAccess: 'PUBLIC_TOKEN', status: 'LIVE', sfuProvider: 'livekit' } }),
          isFacilitatorAssignedToMeeting: async () => ({ ok: true, data: true }),
          generateGuestToken: async () => { mints++; return { token: 't', serverUrl: 'wss://lk' }; },
          persistDecision: async () => { persists++; return { ok: true, persistedStatus: 'APPROVED' }; },
        }
      );
      assert(
        'ID05-MISSING-ACTUAL-MEETING-UUID-REJECTED',
        'Missing/blank actualMeeting.id fails closed (FORBIDDEN) with 0 tokens & 0 persists',
        rBlankMtgId.success === false && rBlankMtgId.status === 'FORBIDDEN' && mints === 0 && persists === 0
      );
    }

    // ID06: Missing/blank record.meetingId fails closed BEFORE loadMeeting is invoked
    {
      const h = createApprovalHarness();
      let loadMeetingCalls = 0;
      let mints = 0;
      const rMissingReqMtgId = await h.realDecisionCore.executeGuestDecisionInternal(
        { requestId: 'greq_1', decision: 'APPROVE', deciderUserId: 'uid_sa_a', deciderRole: 'Super Admin', tenantId: TENANT_A, meetingPublicId: 'pub-1' },
        {
          loadRequest: async () => ({ ok: true, data: { id: 'greq_1', tenantId: TENANT_A, meetingId: '   ', meetingPublicId: 'pub-1', guestName: 'G', guestEmail: 'g@x.org', status: 'PENDING', requestToken: 't', requestedAt: '2026-11-30T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } }),
          loadMeeting: async () => { loadMeetingCalls++; return { ok: true, data: null }; },
          isFacilitatorAssignedToMeeting: async () => ({ ok: true, data: true }),
          generateGuestToken: async () => { mints++; return { token: 't', serverUrl: 'wss://lk' }; },
          persistDecision: async () => ({ ok: true, persistedStatus: 'APPROVED' }),
        }
      );
      assert(
        'ID06-MISSING-REQUEST-MEETING-UUID-REJECTED-BEFORE-QUERY',
        'Missing/blank record.meetingId fails closed (FORBIDDEN) BEFORE loadMeeting is called (0 loadMeeting calls, 0 tokens)',
        rMissingReqMtgId.success === false &&
          rMissingReqMtgId.status === 'FORBIDDEN' &&
          loadMeetingCalls === 0 &&
          mints === 0
      );
    }

    // ID07: Malformed/non-string identity values fail closed in mapper and decision core
    {
      const h = createApprovalHarness();
      const base = makeDbMeetingRow();
      const mNonStrId = h.realDecisionCore.mapDbRowToGuestDecisionMeeting({ ...base, id: 42 });
      const mNonStrTenant = h.realDecisionCore.mapDbRowToGuestDecisionMeeting({ ...base, tenant_id: {} });
      const mNonStrPub = h.realDecisionCore.mapDbRowToGuestDecisionMeeting({ ...base, public_id: true });
      const mNullRow = h.realDecisionCore.mapDbRowToGuestDecisionMeeting(null);
      const mEmptyObj = h.realDecisionCore.mapDbRowToGuestDecisionMeeting({});
      assert(
        'ID07-MALFORMED-IDENTITY-VALUES-FAIL-CLOSED',
        'Malformed/non-string DB identity fields (id=42, tenant_id={}, public_id=true, null row, empty object) return null from mapDbRowToGuestDecisionMeeting',
        mNonStrId === null &&
          mNonStrTenant === null &&
          mNonStrPub === null &&
          mNullRow === null &&
          mEmptyObj === null
      );
    }
  }

  // ---------------------------------------------------------------------------
  // G. F-39C-02: VALIDATED TENANT NORMALIZATION & QUERY/DECISION BINDING (TN01 - TN07)
  // ---------------------------------------------------------------------------
  console.log('\n[7] F-39C-02 — Validated Tenant Normalization & Query/Decision Binding (TN01 - TN07)');
  {
    // TN01: Valid tenant identifier passed consistently to both loadRequest & loadMeeting
    {
      const row = makeDbMeetingRow({ id: 'mtg_tn01', public_id: 'pub-tn01', status: 'LIVE', participant_access: 'PUBLIC_TOKEN' });
      const h = createApprovalHarness({ meetingRows: [row] });
      const req = await h.seedPendingRequest(row);
      const res = await h.realGuestSvc.decideGuestRequest({
        requestId: req.requestId,
        decision: 'APPROVE',
        deciderUserId: 'uid_sa_a',
        deciderRole: 'Super Admin',
        tenantId: TENANT_A,
        meetingPublicId: row.public_id,
      });
      assert(
        'TN01-VALID-TENANT-CONSISTENT',
        'Valid tenantId is passed identically to meeting_guest_requests and meetings queries and approves cleanly',
        res.success === true &&
          res.status === 'APPROVED' &&
          h.requestQueryLog[0].filters.tenant_id === TENANT_A &&
          h.meetingQueryLog[0].filters.tenant_id === TENANT_A &&
          h.meetingQueryLog[0].requireNotDeleted === true
      );
    }

    // TN02: Surrounding-whitespace tenantId is normalized ONCE to cleanTenantId across BOTH loadRequest & loadMeeting
    {
      const row = makeDbMeetingRow({ id: 'mtg_tn02', public_id: 'pub-tn02', status: 'SCHEDULED', participant_access: 'PUBLIC_TOKEN' });
      const h = createApprovalHarness({ meetingRows: [row] });
      const req = await h.seedPendingRequest(row);
      const res = await h.realGuestSvc.decideGuestRequest({
        requestId: req.requestId,
        decision: 'APPROVE',
        deciderUserId: 'uid_sa_a',
        deciderRole: 'Super Admin',
        tenantId: `  ${TENANT_A}  `,
        meetingPublicId: row.public_id,
      });
      assert(
        'TN02-PADDED-TENANT-NORMALIZED-IDENTICALLY',
        'Surrounding-whitespace tenantId is normalized to trimmed cleanTenantId in BOTH loadRequest and loadMeeting (zero query divergence)',
        res.success === true &&
          res.status === 'APPROVED' &&
          h.requestQueryLog[0].filters.tenant_id === TENANT_A &&
          h.meetingQueryLog[0].filters.tenant_id === TENANT_A,
        `reqTenant=${JSON.stringify(h.requestQueryLog[0]?.filters?.tenant_id)} mtgTenant=${JSON.stringify(h.meetingQueryLog[0]?.filters?.tenant_id)} status=${res.status}`
      );
    }

    // TN03 & TN04: Missing, empty, and whitespace-only tenantId fail closed BEFORE any DB query
    {
      const row = makeDbMeetingRow({ id: 'mtg_tn03', public_id: 'pub-tn03' });
      const h = createApprovalHarness({ meetingRows: [row] });
      const req = await h.seedPendingRequest(row);

      const rMissing = await h.realGuestSvc.decideGuestRequest({
        requestId: req.requestId,
        decision: 'APPROVE',
        deciderUserId: 'uid_sa_a',
        deciderRole: 'Super Admin',
        tenantId: undefined,
        meetingPublicId: row.public_id,
      });
      const rEmpty = await h.realGuestSvc.decideGuestRequest({
        requestId: req.requestId,
        decision: 'APPROVE',
        deciderUserId: 'uid_sa_a',
        deciderRole: 'Super Admin',
        tenantId: '',
        meetingPublicId: row.public_id,
      });
      const rSpaces = await h.realGuestSvc.decideGuestRequest({
        requestId: req.requestId,
        decision: 'APPROVE',
        deciderUserId: 'uid_sa_a',
        deciderRole: 'Super Admin',
        tenantId: '   \t  ',
        meetingPublicId: row.public_id,
      });
      assert(
        'TN03-MISSING-TENANT-FAIL-CLOSED-ZERO-QUERIES',
        'Missing (undefined) tenantId fails closed (INVALID_REQUEST) with 0 DB queries and 0 side effects',
        rMissing.success === false &&
          rMissing.status === 'INVALID_REQUEST' &&
          h.requestQueryLog.length === 0 &&
          h.meetingQueryLog.length === 0 &&
          h.stats().tokenMintCalls === 0
      );
      assert(
        'TN04-EMPTY-AND-WHITESPACE-TENANT-FAIL-CLOSED-ZERO-QUERIES',
        'Empty and whitespace-only tenantId fail closed (INVALID_REQUEST) with 0 DB queries and 0 side effects',
        rEmpty.success === false &&
          rEmpty.status === 'INVALID_REQUEST' &&
          rSpaces.success === false &&
          rSpaces.status === 'INVALID_REQUEST' &&
          h.requestQueryLog.length === 0 &&
          h.meetingQueryLog.length === 0 &&
          h.stats().tokenMintCalls === 0
      );
    }

    // TN05: Unknown/invalid tenantId fails closed with 0 meeting queries & 0 side effects
    {
      const row = makeDbMeetingRow({ id: 'mtg_tn05', public_id: 'pub-tn05' });
      const h = createApprovalHarness({ meetingRows: [row] });
      const req = await h.seedPendingRequest(row);
      const rInvalid = await h.realGuestSvc.decideGuestRequest({
        requestId: req.requestId,
        decision: 'APPROVE',
        deciderUserId: 'uid_sa_a',
        deciderRole: 'Super Admin',
        tenantId: 'invalid-tenant-id-999',
        meetingPublicId: row.public_id,
      });
      assert(
        'TN05-INVALID-TENANT-FAIL-CLOSED',
        'Unknown/invalid tenantId fails closed (NOT_FOUND) with 0 meeting queries and 0 side effects',
        rInvalid.success === false &&
          rInvalid.status === 'NOT_FOUND' &&
          h.meetingQueryLog.length === 0 &&
          h.stats().tokenMintCalls === 0 &&
          h.stats().guestUpdateCalls === 0
      );
    }

    // TN06: Request tenant vs decision-core cleanTenantId mismatch rejected BEFORE loadMeeting
    {
      const h = createApprovalHarness();
      let loadMeetingCalls = 0;
      let mints = 0;
      const rReqMismatch = await h.realDecisionCore.executeGuestDecisionInternal(
        { requestId: 'greq_1', decision: 'APPROVE', deciderUserId: 'uid_sa_a', deciderRole: 'Super Admin', tenantId: TENANT_A, meetingPublicId: 'pub-1' },
        {
          loadRequest: async () => ({ ok: true, data: { id: 'greq_1', tenantId: TENANT_B, meetingId: 'mtg_1', meetingPublicId: 'pub-1', guestName: 'G', guestEmail: 'g@x.org', status: 'PENDING', requestToken: 't', requestedAt: '2026-11-30T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } }),
          loadMeeting: async () => { loadMeetingCalls++; return { ok: true, data: null }; },
          isFacilitatorAssignedToMeeting: async () => ({ ok: true, data: true }),
          generateGuestToken: async () => { mints++; return { token: 't', serverUrl: 'wss://lk' }; },
          persistDecision: async () => ({ ok: true, persistedStatus: 'APPROVED' }),
        }
      );
      assert(
        'TN06-REQUEST-TENANT-MISMATCH-BEFORE-MEETING-QUERY',
        'Request tenantId mismatch (TENANT_B vs TENANT_A) fails closed (FORBIDDEN) BEFORE loadMeeting is called (0 meeting queries, 0 tokens)',
        rReqMismatch.success === false &&
          rReqMismatch.status === 'FORBIDDEN' &&
          loadMeetingCalls === 0 &&
          mints === 0
      );
    }

    // TN07: Query-returned meeting tenantId mismatch vs cleanTenantId rejected with 0 side effects
    {
      const rowA = makeDbMeetingRow({ id: 'mtg_tn07', public_id: 'pub-tn07', tenant_id: TENANT_A });
      const wrongTenantRow = makeDbMeetingRow({ id: 'mtg_tn07', public_id: 'pub-tn07', tenant_id: TENANT_B });
      const h = createApprovalHarness({
        meetingRows: [rowA],
        simulateMeetingRawOverride: wrongTenantRow,
      });
      const req = await h.seedPendingRequest(rowA);
      const rQueryMismatch = await h.decisionRoute.POST({
        json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: rowA.public_id }),
      });
      assert(
        'TN07-QUERY-RETURNED-TENANT-MISMATCH-REJECTED',
        'If loadMeeting returns a row with mismatched tenant_id (TENANT_B for TENANT_A), decision fails closed (403 FORBIDDEN) with 0 tokens & 0 DB updates',
        rQueryMismatch.status === 403 &&
          rQueryMismatch.body.error === 'FORBIDDEN' &&
          h.stats().tokenMintCalls === 0 &&
          h.stats().guestUpdateCalls === 0
      );
    }
  }

  // ---------------------------------------------------------------------------
  // H. F-39C-03: loadMeeting QUERY ERROR, MISSING ROW, SOFT-DELETE & MALFORMED ROW (LM01 - LM05)
  // ---------------------------------------------------------------------------
  console.log('\n[8] F-39C-03 — loadMeeting Query Failure, Missing Row, Soft-Delete & Malformed Row (LM01 - LM05)');
  {
    // LM01: Supabase query error (e.g., PGRST116 duplicate rows or DB permission error) -> 500 PERSISTENCE_ERROR, 0 side effects
    {
      const row = makeDbMeetingRow({ id: 'mtg_lm01', public_id: 'pub-lm01', status: 'LIVE', participant_access: 'PUBLIC_TOKEN' });
      const hPerm = createApprovalHarness({
        meetingRows: [row],
        simulateMeetingQueryError: { code: '42501', message: 'permission denied for table meetings' },
      });
      const req1 = await hPerm.seedPendingRequest(row);
      const rPerm = await hPerm.decisionRoute.POST({
        json: async () => ({ requestId: req1.requestId, decision: 'APPROVE', publicId: row.public_id }),
      });

      const hDup = createApprovalHarness({
        meetingRows: [row],
        simulateMeetingQueryError: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' },
      });
      const req2 = await hDup.seedPendingRequest(row);
      const rDup = await hDup.decisionRoute.POST({
        json: async () => ({ requestId: req2.requestId, decision: 'APPROVE', publicId: row.public_id }),
      });

      const st1 = hPerm.stats();
      const st2 = hDup.stats();
      const dbReq1 = hPerm.guestRows.find((g) => g.id === req1.requestId);
      assert(
        'LM01-LOADMEETING-SUPABASE-QUERY-ERROR',
        'Supabase query error (42501 permission error & PGRST116 duplicate rows) inside loadMeeting returns 500 PERSISTENCE_ERROR with 0 tokens, 0 DB updates, 0 participant regs, and zero internal DB leak',
        rPerm.status === 500 &&
          rPerm.body.error === 'PERSISTENCE_ERROR' &&
          !JSON.stringify(rPerm.body).includes('42501') &&
          rDup.status === 500 &&
          rDup.body.error === 'PERSISTENCE_ERROR' &&
          st1.tokenMintCalls === 0 &&
          st1.guestUpdateCalls === 0 &&
          st1.participantRegCalls === 0 &&
          st2.tokenMintCalls === 0 &&
          st2.guestUpdateCalls === 0 &&
          dbReq1.status === 'PENDING',
        `perm=${rPerm.status}/${rPerm.body?.error} dup=${rDup.status}/${rDup.body?.error}`
      );
    }

    // LM02: Unexpected thrown exception inside loadMeeting -> 500 PERSISTENCE_ERROR, 0 side effects
    {
      const row = makeDbMeetingRow({ id: 'mtg_lm02', public_id: 'pub-lm02', status: 'LIVE', participant_access: 'PUBLIC_TOKEN' });
      const h = createApprovalHarness({ meetingRows: [row], simulateMeetingQueryThrow: true });
      const req = await h.seedPendingRequest(row);
      const res = await h.decisionRoute.POST({
        json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }),
      });
      assert(
        'LM02-LOADMEETING-THROWN-EXCEPTION',
        'Thrown transport exception inside loadMeeting fails closed (500 PERSISTENCE_ERROR) with 0 tokens, 0 DB updates, and zero stack/error leak',
        res.status === 500 &&
          res.body.error === 'PERSISTENCE_ERROR' &&
          !JSON.stringify(res.body).includes('socket_reset') &&
          h.stats().tokenMintCalls === 0 &&
          h.stats().guestUpdateCalls === 0
      );
    }

    // LM03: Missing meeting row inside loadMeeting ({ data: null, error: null }) -> 403 FORBIDDEN, 0 side effects
    {
      const row = makeDbMeetingRow({ id: 'mtg_lm03', public_id: 'pub-lm03', status: 'LIVE', participant_access: 'PUBLIC_TOKEN' });
      const h = createApprovalHarness({ meetingRows: [row], simulateMeetingMissingInLoad: true });
      const req = await h.seedPendingRequest(row);
      const res = await h.decisionRoute.POST({
        json: async () => ({ requestId: req.requestId, decision: 'APPROVE', publicId: row.public_id }),
      });
      const dbReq = h.guestRows.find((g) => g.id === req.requestId);
      assert(
        'LM03-LOADMEETING-MISSING-ROW',
        'Missing meeting inside loadMeeting ({ data: null, error: null }) fails closed (403 FORBIDDEN) with 0 tokens, 0 DB updates, row stays PENDING',
        res.status === 403 &&
          res.body.error === 'FORBIDDEN' &&
          h.stats().tokenMintCalls === 0 &&
          h.stats().guestUpdateCalls === 0 &&
          dbReq.status === 'PENDING'
      );
    }

    // LM04: Soft-deleted meeting rejected both by loadMeeting .is('deleted_at', null) AND by mapDbRowToGuestDecisionMeeting
    {
      const row = makeDbMeetingRow({
        id: 'mtg_lm04',
        public_id: 'pub-lm04',
        status: 'LIVE',
        participant_access: 'PUBLIC_TOKEN',
        deleted_at: '2026-10-15T12:00:00Z',
      });
      // 1. Direct decideGuestRequest against soft-deleted row (tests .is('deleted_at', null) filter)
      const hFilter = createApprovalHarness({ meetingRows: [row] });
      const req1 = await hFilter.seedPendingRequest(row);
      const rFilter = await hFilter.realGuestSvc.decideGuestRequest({
        requestId: req1.requestId,
        decision: 'APPROVE',
        deciderUserId: 'uid_sa_a',
        deciderRole: 'Super Admin',
        tenantId: TENANT_A,
        meetingPublicId: row.public_id,
      });
      // 2. Even if DB returned the soft-deleted row bypassing filter, mapDbRowToGuestDecisionMeeting rejects it (null -> FORBIDDEN)
      const hMapper = createApprovalHarness({ meetingRows: [row], simulateMeetingRawOverride: row });
      const req2 = await hMapper.seedPendingRequest(row);
      const rMapper = await hMapper.realGuestSvc.decideGuestRequest({
        requestId: req2.requestId,
        decision: 'APPROVE',
        deciderUserId: 'uid_sa_a',
        deciderRole: 'Super Admin',
        tenantId: TENANT_A,
        meetingPublicId: row.public_id,
      });
      assert(
        'LM04-LOADMEETING-SOFT-DELETED-REJECTED',
        'Soft-deleted meeting (deleted_at IS NOT NULL) is rejected by BOTH loadMeeting .is(deleted_at, null) filter AND mapDbRowToGuestDecisionMeeting (FORBIDDEN, 0 tokens, 0 DB updates)',
        rFilter.success === false &&
          rFilter.status === 'FORBIDDEN' &&
          hFilter.meetingQueryLog[0].requireNotDeleted === true &&
          hFilter.stats().tokenMintCalls === 0 &&
          hFilter.stats().guestUpdateCalls === 0 &&
          rMapper.success === false &&
          rMapper.status === 'FORBIDDEN' &&
          hMapper.stats().tokenMintCalls === 0 &&
          hMapper.stats().guestUpdateCalls === 0,
        `filter=${rFilter.status} mapper=${rMapper.status}`
      );
    }

    // LM05: Malformed DB rows reaching loadMeeting (non-string status / participant_access / empty row) fail closed
    {
      const validRow = makeDbMeetingRow({ id: 'mtg_lm05', public_id: 'pub-lm05', status: 'LIVE', participant_access: 'PUBLIC_TOKEN' });

      const hBadStatus = createApprovalHarness({
        meetingRows: [validRow],
        simulateMeetingRawOverride: { ...validRow, status: 123 },
      });
      const reqStatus = await hBadStatus.seedPendingRequest(validRow);
      const rBadStatus = await hBadStatus.decisionRoute.POST({
        json: async () => ({ requestId: reqStatus.requestId, decision: 'APPROVE', publicId: validRow.public_id }),
      });

      const hBadAccess = createApprovalHarness({
        meetingRows: [validRow],
        simulateMeetingRawOverride: { ...validRow, participant_access: ['PUBLIC_TOKEN'] },
      });
      const reqAccess = await hBadAccess.seedPendingRequest(validRow);
      const rBadAccess = await hBadAccess.decisionRoute.POST({
        json: async () => ({ requestId: reqAccess.requestId, decision: 'APPROVE', publicId: validRow.public_id }),
      });

      const hEmptyRow = createApprovalHarness({
        meetingRows: [validRow],
        simulateMeetingRawOverride: {},
      });
      const reqEmpty = await hEmptyRow.seedPendingRequest(validRow);
      const rEmptyRow = await hEmptyRow.decisionRoute.POST({
        json: async () => ({ requestId: reqEmpty.requestId, decision: 'APPROVE', publicId: validRow.public_id }),
      });

      assert(
        'LM05-LOADMEETING-MALFORMED-DB-ROWS-FAIL-CLOSED',
        'Malformed DB rows (status=123 -> 400 MEETING_CLOSED, participant_access=[PUBLIC_TOKEN] -> 403 GUEST_ACCESS_DISABLED, {} -> 403 FORBIDDEN) fail closed with 0 tokens & 0 DB updates',
        rBadStatus.status === 400 &&
          rBadStatus.body.error === 'MEETING_CLOSED' &&
          hBadStatus.stats().tokenMintCalls === 0 &&
          hBadStatus.stats().guestUpdateCalls === 0 &&
          rBadAccess.status === 403 &&
          rBadAccess.body.error === 'GUEST_ACCESS_DISABLED' &&
          hBadAccess.stats().tokenMintCalls === 0 &&
          hBadAccess.stats().guestUpdateCalls === 0 &&
          rEmptyRow.status === 403 &&
          rEmptyRow.body.error === 'FORBIDDEN' &&
          hEmptyRow.stats().tokenMintCalls === 0 &&
          hEmptyRow.stats().guestUpdateCalls === 0,
        `badStatus=${rBadStatus.status}/${rBadStatus.body?.error} badAccess=${rBadAccess.status}/${rBadAccess.body?.error} empty=${rEmptyRow.status}/${rEmptyRow.body?.error}`
      );
    }
  }

  console.log('\n========================================================================');
  console.log(` PHASE 2B.6.79/81 (AUTH-39B + AUTH-39D) RESULT: ${passed} PASSED / ${failed} FAILED (TOTAL ${passed + failed})`);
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
