/**
 * scripts/test_phase2b666_auth27_all_students_compatibility.js
 * Phase 2B.6.66 (AUTH-27) — Targeted F-65-01 ALL_STUDENTS Compatibility &
 * Real Query-to-Route Integration Regression Suite
 *
 * Exercises REAL lib/meetings/queries.ts (getMeetingById & getMeetings) wired
 * directly into REAL HTTP route handlers:
 *   - app/api/meetings/join/route.ts
 *   - app/api/meetings/action/route.ts
 *   - app/api/meetings/guest/request/route.ts
 *   - app/api/meetings/guest/status/route.ts
 *   - app/api/meetings/guest/requests/route.ts
 *   - app/api/meetings/guest/decision/route.ts
 * and REAL lib/auth/server.ts (getAuthoritativeSession) for inactive membership denial.
 *
 * Zero mocking away of getMeetingById() or getMeetings(); zero Markdown report hash
 * dependencies; zero DB/network calls.
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const results = [];

function assert(id, desc, cond, detail = '') {
  if (cond) {
    results.push({ id, status: 'PASS', desc });
    console.log(`  [PASS] ${id}: ${desc}`);
  } else {
    results.push({ id, status: 'FAIL', desc, detail });
    console.error(`  [FAIL] ${id}: ${desc}${detail ? ' — ' + detail : ''}`);
  }
}

function loadTsModule(relPath, mockMap = {}, cache = new Map()) {
  const fullPath = path.join(ROOT, relPath);
  if (cache.has(fullPath)) return cache.get(fullPath).exports;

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

  const mod = { exports: {} };
  cache.set(fullPath, mod);
  const origLoad = Module._load;

  function customRequire(request) {
    if (Object.prototype.hasOwnProperty.call(mockMap, request)) {
      return mockMap[request];
    }
    if (request === 'next/server') {
      return {
        NextRequest: class NextRequest {},
        NextResponse: {
          json: (body, init = {}) => ({
            status: init.status || 200,
            headers: init.headers || {},
            body,
            json: async () => body,
          }),
        },
      };
    }
    if (request.startsWith('@/')) {
      const target = request.slice(2);
      const candidates = [
        path.join(ROOT, target + '.ts'),
        path.join(ROOT, target + '.tsx'),
        path.join(ROOT, target + '.js'),
        path.join(ROOT, target, 'index.ts'),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) {
          if (c.endsWith('.ts') || c.endsWith('.tsx')) {
            return loadTsModule(path.relative(ROOT, c), mockMap, cache);
          }
          return origLoad.call(Module, c, module, false);
        }
      }
    }
    if (request.startsWith('.')) {
      const baseDir = path.dirname(fullPath);
      const resolved = path.resolve(baseDir, request);
      const candidates = [resolved, resolved + '.ts', resolved + '.tsx', resolved + '.js'];
      for (const c of candidates) {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) {
          if (c.endsWith('.ts') || c.endsWith('.tsx')) {
            return loadTsModule(path.relative(ROOT, c), mockMap, cache);
          }
          return origLoad.call(Module, c, module, false);
        }
      }
    }
    return origLoad.call(Module, request, module, false);
  }

  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', transpiled);
  fn(mod.exports, customRequire, mod, fullPath, path.dirname(fullPath));
  return mod.exports;
}

/**
 * Evaluates a single PostgREST filter expression used by queries.ts
 * (supports `col.eq.val` and `col.in.(v1,v2,...)`).
 */
function evalOrClause(row, expr) {
  const parts = [];
  let depth = 0;
  let buf = '';
  for (const ch of expr) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) parts.push(buf.trim());

  return parts.some((part) => {
    const eqMatch = /^([a-zA-Z0-9_]+)\.eq\.(.+)$/.exec(part);
    if (eqMatch) {
      const [, col, val] = eqMatch;
      return String(row[col] ?? '') === val;
    }
    const inMatch = /^([a-zA-Z0-9_]+)\.in\.\((.*)\)$/.exec(part);
    if (inMatch) {
      const [, col, rawVals] = inMatch;
      const vals = rawVals
        .split(',')
        .map((v) => v.trim().replace(/^"(.*)"$/, '$1'))
        .filter(Boolean);
      return row[col] !== null && row[col] !== undefined && vals.includes(String(row[col]));
    }
    return false;
  });
}

/**
 * Controlled in-memory PostgreSQL/PostgREST fixture that faithfully executes
 * .select(), .eq(), .is(), .in(), .not('col', 'in', '(...)'), .or(), .order(),
 * .limit(), .insert(), .maybeSingle(), .single() and records every table/filter call.
 */
function createFixtureSupabase(db) {
  const queryLog = [];

  function from(table) {
    return {
      select(cols) {
        const filters = [];
        const entry = { table, op: 'select', cols, filters: [] };
        queryLog.push(entry);

        const applyFilters = () => {
          let rows = [...(db[table] || [])];
          for (const f of filters) {
            rows = rows.filter(f);
          }
          return rows;
        };

        const chain = {
          eq(col, val) {
            entry.filters.push({ op: 'eq', col, val });
            filters.push((r) => r[col] === val);
            return chain;
          },
          is(col, val) {
            entry.filters.push({ op: 'is', col, val });
            filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
            return chain;
          },
          in(col, arr) {
            entry.filters.push({ op: 'in', col, arr: [...arr] });
            filters.push((r) => arr.includes(r[col]));
            return chain;
          },
          not(col, op, rawVal) {
            entry.filters.push({ op: 'not', col, subOp: op, rawVal });
            if (op === 'in') {
              const inner = String(rawVal).replace(/^\(/, '').replace(/\)$/, '');
              const excluded = inner
                .split(',')
                .map((s) => s.trim().replace(/^"(.*)"$/, '$1'))
                .filter(Boolean);
              filters.push((r) => !excluded.includes(String(r[col] ?? '')));
            }
            return chain;
          },
          or(expr) {
            entry.filters.push({ op: 'or', expr });
            filters.push((r) => evalOrClause(r, expr));
            return chain;
          },
          order(col, opts = {}) {
            entry.filters.push({ op: 'order', col, opts });
            return chain;
          },
          limit(n) {
            entry.filters.push({ op: 'limit', n });
            return {
              then(resolve) {
                resolve({ data: applyFilters().slice(0, n), error: null });
              },
            };
          },
          async maybeSingle() {
            const rows = applyFilters();
            return { data: rows[0] || null, error: null };
          },
          async single() {
            const rows = applyFilters();
            if (rows.length !== 1) return { data: null, error: { message: 'Expected single row' } };
            return { data: rows[0], error: null };
          },
          then(resolve) {
            resolve({ data: applyFilters(), error: null });
          },
        };
        return chain;
      },
      insert(payload) {
        const entry = { table, op: 'insert' };
        queryLog.push(entry);
        const rec = { ...payload };
        db[table] = db[table] || [];
        db[table].push(rec);
        return {
          select() {
            return {
              async single() {
                return { data: { id: rec.id }, error: null };
              },
            };
          },
        };
      },
    };
  }

  return {
    from,
    queryLog,
    auth: {
      getUser: async () => ({ data: { user: db.__authUser || null }, error: null }),
    },
  };
}

function buildSeedDb() {
  const now = new Date().toISOString();
  return {
    meetings: [
      {
        id: 'mtg_all_nocohort',
        tenant_id: 'ten_a',
        public_id: 'mtg-all-nocohort',
        title: 'Tenant Town Hall (All Students, No Cohort)',
        description: 'Open to all active students in tenant A',
        status: 'LIVE',
        participant_access: 'ALL_STUDENTS',
        cohort_id: null,
        training_session_id: null,
        facilitator_id: 'pers_fac_1',
        provider: 'LIVEKIT',
        provider_room_id: 'mtg-all-nocohort',
        provider_room_url: null,
        scheduled_start: now,
        scheduled_end: new Date(Date.now() + 3600000).toISOString(),
        settings: { allowChat: true, allowScreenShare: true, muteOnEntry: false },
        recording_enabled: false,
        recording_status: 'NOT_STARTED',
        recording_metadata: {},
        created_at: now,
        updated_at: now,
        deleted_at: null,
      },
      {
        id: 'mtg_all_diffcohort',
        tenant_id: 'ten_a',
        public_id: 'mtg-all-diffcohort',
        title: 'Cross-Cohort Seminar (All Students, Cohort 2)',
        description: 'Tagged with coh_2 but open to ALL_STUDENTS',
        status: 'LIVE',
        participant_access: 'ALL_STUDENTS',
        cohort_id: 'coh_2',
        training_session_id: null,
        facilitator_id: 'pers_fac_1',
        provider: 'LIVEKIT',
        provider_room_id: 'mtg-all-diffcohort',
        provider_room_url: null,
        scheduled_start: now,
        scheduled_end: new Date(Date.now() + 3600000).toISOString(),
        settings: { allowChat: true, allowScreenShare: true, muteOnEntry: false },
        recording_enabled: false,
        recording_status: 'NOT_STARTED',
        recording_metadata: {},
        created_at: now,
        updated_at: now,
        deleted_at: null,
      },
      {
        id: 'mtg_cohort_1',
        tenant_id: 'ten_a',
        public_id: 'mtg-cohort-1',
        title: 'Cohort 1 Private Class',
        description: 'Restricted to coh_1',
        status: 'LIVE',
        participant_access: 'COHORT_ONLY',
        cohort_id: 'coh_1',
        training_session_id: null,
        facilitator_id: 'pers_fac_1',
        provider: 'LIVEKIT',
        provider_room_id: 'mtg-cohort-1',
        provider_room_url: null,
        scheduled_start: now,
        scheduled_end: new Date(Date.now() + 3600000).toISOString(),
        settings: { allowChat: true, allowScreenShare: true, muteOnEntry: false },
        recording_enabled: false,
        recording_status: 'NOT_STARTED',
        recording_metadata: {},
        created_at: now,
        updated_at: now,
        deleted_at: null,
      },
      {
        id: 'mtg_cohort_2',
        tenant_id: 'ten_a',
        public_id: 'mtg-cohort-2',
        title: 'Cohort 2 Private Class',
        description: 'Restricted to coh_2',
        status: 'LIVE',
        participant_access: 'COHORT_ONLY',
        cohort_id: 'coh_2',
        training_session_id: null,
        facilitator_id: 'pers_fac_2',
        provider: 'LIVEKIT',
        provider_room_id: 'mtg-cohort-2',
        provider_room_url: null,
        scheduled_start: now,
        scheduled_end: new Date(Date.now() + 3600000).toISOString(),
        settings: { allowChat: true, allowScreenShare: true, muteOnEntry: false },
        recording_enabled: false,
        recording_status: 'NOT_STARTED',
        recording_metadata: {},
        created_at: now,
        updated_at: now,
        deleted_at: null,
      },
      {
        id: 'mtg_cohort_null',
        tenant_id: 'ten_a',
        public_id: 'mtg-cohort-null',
        title: 'Misconfigured Cohort-Only Without Cohort',
        description: 'COHORT_ONLY with null cohort_id must fail closed',
        status: 'LIVE',
        participant_access: 'COHORT_ONLY',
        cohort_id: null,
        training_session_id: null,
        facilitator_id: 'pers_fac_1',
        provider: 'LIVEKIT',
        provider_room_id: 'mtg-cohort-null',
        provider_room_url: null,
        scheduled_start: now,
        scheduled_end: new Date(Date.now() + 3600000).toISOString(),
        settings: { allowChat: true, allowScreenShare: true, muteOnEntry: false },
        recording_enabled: false,
        recording_status: 'NOT_STARTED',
        recording_metadata: {},
        created_at: now,
        updated_at: now,
        deleted_at: null,
      },
      {
        id: 'mtg_public_tok',
        tenant_id: 'ten_a',
        public_id: 'mtg-public-tok',
        title: 'Public Token Guest Webinar',
        description: 'External guest waiting room meeting',
        status: 'LIVE',
        participant_access: 'PUBLIC_TOKEN',
        cohort_id: null,
        training_session_id: null,
        facilitator_id: 'pers_fac_1',
        provider: 'LIVEKIT',
        provider_room_id: 'mtg-public-tok',
        provider_room_url: null,
        scheduled_start: now,
        scheduled_end: new Date(Date.now() + 3600000).toISOString(),
        settings: { allowChat: true, allowScreenShare: true, muteOnEntry: false },
        recording_enabled: false,
        recording_status: 'NOT_STARTED',
        recording_metadata: {},
        created_at: now,
        updated_at: now,
        deleted_at: null,
      },
      {
        id: 'mtg_ten_b_all',
        tenant_id: 'ten_b',
        public_id: 'mtg-ten-b-all',
        title: 'Tenant B All Students Meeting',
        description: 'Cross-tenant meeting must never leak to Tenant A',
        status: 'LIVE',
        participant_access: 'ALL_STUDENTS',
        cohort_id: null,
        training_session_id: null,
        facilitator_id: 'pers_fac_b',
        provider: 'LIVEKIT',
        provider_room_id: 'mtg-ten-b-all',
        provider_room_url: null,
        scheduled_start: now,
        scheduled_end: new Date(Date.now() + 3600000).toISOString(),
        settings: { allowChat: true, allowScreenShare: true, muteOnEntry: false },
        recording_enabled: false,
        recording_status: 'NOT_STARTED',
        recording_metadata: {},
        created_at: now,
        updated_at: now,
        deleted_at: null,
      },
    ],
    students: [
      { id: 'stu_no_enrol', user_id: 'auth_stu_no_enrol', tenant_id: 'ten_a', status: 'ACTIVE' },
      { id: 'stu_coh1', user_id: 'auth_stu_coh1', tenant_id: 'ten_a', status: 'ACTIVE' },
      { id: 'stu_inactive_enrol', user_id: 'auth_stu_inactive_enrol', tenant_id: 'ten_a', status: 'ACTIVE' },
      { id: 'stu_suspended', user_id: 'auth_stu_suspended', tenant_id: 'ten_a', status: 'SUSPENDED' },
      { id: 'stu_withdrawn', user_id: 'auth_stu_withdrawn', tenant_id: 'ten_a', status: 'WITHDRAWN' },
      { id: 'stu_ten_b', user_id: 'auth_stu_ten_b', tenant_id: 'ten_b', status: 'ACTIVE' },
    ],
    enrolments: [
      { id: 'enr_1', student_id: 'stu_coh1', cohort_id: 'coh_1', tenant_id: 'ten_a', status: 'ACTIVE' },
      { id: 'enr_2', student_id: 'stu_coh1', cohort_id: 'coh_2', tenant_id: 'ten_a', status: 'WITHDRAWN' },
      { id: 'enr_3', student_id: 'stu_inactive_enrol', cohort_id: 'coh_1', tenant_id: 'ten_a', status: 'CANCELLED' },
      { id: 'enr_4', student_id: 'stu_inactive_enrol', cohort_id: 'coh_2', tenant_id: 'ten_a', status: 'WITHDRAWN' },
    ],
    personnel: [
      { id: 'pers_fac_1', user_id: 'auth_fac_1', tenant_id: 'ten_a', employment_status: 'active', full_name: 'Dr. Ada' },
      { id: 'pers_fac_2', user_id: 'auth_fac_2', tenant_id: 'ten_a', employment_status: 'active', full_name: 'Prof. Obi' },
    ],
    cohorts: [
      { id: 'coh_1', name: 'Cohort Alpha', programme_id: 'prog_1', tenant_id: 'ten_a', lead_facilitator_id: 'pers_fac_1', metadata: { cohort_code: 'COH-A' } },
      { id: 'coh_2', name: 'Cohort Beta', programme_id: 'prog_1', tenant_id: 'ten_a', lead_facilitator_id: 'pers_fac_2', metadata: { cohort_code: 'COH-B' } },
    ],
    training_sessions: [],
    programmes: [{ id: 'prog_1', name: 'Cloud Engineering', tenant_id: 'ten_a' }],
    meeting_guest_requests: [],
    tenant_memberships: [
      { user_id: 'auth_stu_suspended_membership', tenant_id: 'ten_a', role: 'STUDENT', status: 'suspended' },
    ],
  };
}

/**
 * Loads REAL lib/meetings/queries.ts wired directly into REAL join/route.ts,
 * action/route.ts, and guest routes (getMeetingById and getMeetings are NEVER mocked).
 */
function createRealIntegrationHarness({ session, useRealAuthServer = false, authUser = null } = {}) {
  const db = buildSeedDb();
  db.__authUser = authUser;
  const supabase = createFixtureSupabase(db);
  const cache = new Map();

  const supabaseMock = {
    createServerClient: async () => supabase,
    createSupabaseServiceClient: () => supabase,
  };

  let authMock;
  if (useRealAuthServer) {
    authMock = loadTsModule('lib/auth/server.ts', { '@/lib/supabase/server': supabaseMock }, new Map());
  } else {
    authMock = {
      getAuthoritativeSession: async () => session,
      requireAuth: async (_req, opts = {}) => {
        if (!session) {
          return {
            session: null,
            errorResponse: { status: 401, body: { error: 'Unauthorized' }, json: async () => ({ error: 'Unauthorized' }) },
          };
        }
        if (opts.allowedRoles && !opts.allowedRoles.includes(session.role)) {
          return {
            session: null,
            errorResponse: { status: 403, body: { error: 'Forbidden' }, json: async () => ({ error: 'Forbidden' }) },
          };
        }
        return { session, errorResponse: null };
      },
    };
  }

  const sharedMocks = {
    '@/lib/supabase/server': supabaseMock,
    '@/lib/auth/server': authMock,
    '@/lib/meetings/sfu': {
      getSFUService: () => ({
        createRoom: async () => ({ success: true, provider: 'livekit' }),
        generateParticipantToken: async (p) => ({
          token: `real_lk_tok_${p.participantId}_${p.roomId}`,
          serverUrl: 'wss://livekit.staging.local',
        }),
      }),
    },
    '@/lib/meetings/recording-service': {
      registerMeetingParticipant: async () => ({ canPublish: true, requiresConsent: false }),
    },
    '@/lib/utils/rate-limit': {
      getClientIp: () => '127.0.0.1',
      checkRateLimit: () => ({ allowed: true, remaining: 9, retryAfterSeconds: 0 }),
    },
  };

  const realQueries = loadTsModule('lib/meetings/queries.ts', sharedMocks, cache);
  const joinRoute = loadTsModule('app/api/meetings/join/route.ts', sharedMocks, cache);
  const actionRoute = loadTsModule('app/api/meetings/action/route.ts', sharedMocks, cache);
  const guestReqRoute = loadTsModule('app/api/meetings/guest/request/route.ts', sharedMocks, cache);
  const guestStatusRoute = loadTsModule('app/api/meetings/guest/status/route.ts', sharedMocks, cache);
  const guestListRoute = loadTsModule('app/api/meetings/guest/requests/route.ts', sharedMocks, cache);
  const guestDecRoute = loadTsModule('app/api/meetings/guest/decision/route.ts', sharedMocks, cache);

  return {
    db,
    supabase,
    realQueries,
    joinRoute,
    actionRoute,
    guestReqRoute,
    guestStatusRoute,
    guestListRoute,
    guestDecRoute,
  };
}

async function run() {
  console.log('========================================================================');
  console.log(' CLASPTEK PHASE 2B.6.66 (AUTH-27) — ALL_STUDENTS INTEGRATION SUITE');
  console.log('========================================================================');

  // ---------------------------------------------------------------------------
  // 1. REAL getMeetingById() -> REAL join/route.ts & action/route.ts
  // ---------------------------------------------------------------------------
  console.log('\n[1] Real getMeetingById() -> join/route.ts & action/route.ts Integration');

  // AS01: Eligible active Student, ALL_STUDENTS, no cohort enrolment (cohort_id = null)
  {
    const h = createRealIntegrationHarness({
      session: {
        user: { id: 'auth_stu_no_enrol', email: 's1@clasptek.org', user_metadata: { full_name: 'Student Unenrolled' } },
        role: 'Student',
        tenantId: 'ten_a',
      },
    });
    const qRes = await h.realQueries.getMeetingById('mtg-all-nocohort');
    const jRes = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-all-nocohort' }) });
    const aGetRes = await h.actionRoute.GET({ url: 'http://localhost/api/meetings/action?publicId=mtg-all-nocohort' });
    const aStartRes = await h.actionRoute.POST({
      url: 'http://localhost/api/meetings/action',
      json: async () => ({ action: 'START_MEETING', meetingId: 'mtg-all-nocohort' }),
    });
    assert(
      'AS01-ALL-STUDENTS-NO-COHORT',
      'Eligible Student without cohort enrolment accesses ALL_STUDENTS (cohort_id=null) via real getMeetingById -> join (200) & action GET (200), but START_MEETING stays 403',
      qRes.data?.id === 'mtg_all_nocohort' &&
        jRes.status === 200 &&
        jRes.body.isHost === false &&
        jRes.body.role === 'STUDENT' &&
        Boolean(jRes.body.token) &&
        aGetRes.status === 200 &&
        aGetRes.body.meeting?.publicId === 'mtg-all-nocohort' &&
        !('recordingMetadata' in aGetRes.body.meeting) &&
        aStartRes.status === 403,
      `q=${Boolean(qRes.data)} join=${jRes.status} actGet=${aGetRes.status} actStart=${aStartRes.status}`
    );
  }

  // AS02: Eligible active Student, ALL_STUDENTS, different cohort (coh_2 while student enrolled only in coh_1)
  {
    const h = createRealIntegrationHarness({
      session: {
        user: { id: 'auth_stu_coh1', email: 'sc1@clasptek.org', user_metadata: { full_name: 'Student Coh1' } },
        role: 'Student',
        tenantId: 'ten_a',
      },
    });
    const qRes = await h.realQueries.getMeetingById('mtg-all-diffcohort');
    const jRes = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-all-diffcohort' }) });
    const aGetRes = await h.actionRoute.GET({ url: 'http://localhost/api/meetings/action?publicId=mtg-all-diffcohort' });
    assert(
      'AS02-ALL-STUDENTS-DIFF-COHORT',
      'Eligible Student enrolled in coh_1 accesses ALL_STUDENTS meeting tagged coh_2 via real getMeetingById -> join (200) & action GET (200)',
      qRes.data?.id === 'mtg_all_diffcohort' &&
        jRes.status === 200 &&
        Boolean(jRes.body.token) &&
        aGetRes.status === 200,
      `q=${Boolean(qRes.data)} join=${jRes.status} actGet=${aGetRes.status}`
    );
  }

  // AS03: Eligible active Student, COHORT_ONLY, active enrolment -> Allowed on join; action GET remains 403
  {
    const h = createRealIntegrationHarness({
      session: {
        user: { id: 'auth_stu_coh1', email: 'sc1@clasptek.org', user_metadata: { full_name: 'Student Coh1' } },
        role: 'Student',
        tenantId: 'ten_a',
      },
    });
    const qRes = await h.realQueries.getMeetingById('mtg-cohort-1');
    const jRes = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-cohort-1' }) });
    const aGetRes = await h.actionRoute.GET({ url: 'http://localhost/api/meetings/action?publicId=mtg-cohort-1' });
    assert(
      'AS03-COHORT-ONLY-ACTIVE-ENROLMENT',
      'Eligible Student with active coh_1 enrolment joins COHORT_ONLY meeting via real getMeetingById -> join (200); action GET preserves 403',
      qRes.data?.id === 'mtg_cohort_1' && jRes.status === 200 && Boolean(jRes.body.token) && aGetRes.status === 403,
      `q=${Boolean(qRes.data)} join=${jRes.status} actGet=${aGetRes.status}`
    );
  }

  // AS04: Eligible active Student, COHORT_ONLY, NO enrolment (and COHORT_ONLY with null cohort) -> Denied
  {
    const h = createRealIntegrationHarness({
      session: {
        user: { id: 'auth_stu_no_enrol', email: 's1@clasptek.org', user_metadata: {} },
        role: 'Student',
        tenantId: 'ten_a',
      },
    });
    const qNoEnrol = await h.realQueries.getMeetingById('mtg-cohort-1');
    const jNoEnrol = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-cohort-1' }) });
    const aNoEnrol = await h.actionRoute.GET({ url: 'http://localhost/api/meetings/action?publicId=mtg-cohort-1' });
    const qNullCoh = await h.realQueries.getMeetingById('mtg-cohort-null');
    const jNullCoh = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-cohort-null' }) });
    assert(
      'AS04-COHORT-ONLY-NO-ENROLMENT-DENIED',
      'Eligible Student without cohort enrolment is denied COHORT_ONLY (and cohort_id=null COHORT_ONLY) across getMeetingById (null), join (404), action (404)',
      qNoEnrol.data === null &&
        jNoEnrol.status === 404 &&
        aNoEnrol.status === 404 &&
        qNullCoh.data === null &&
        jNullCoh.status === 404,
      `q=${qNoEnrol.data} j=${jNoEnrol.status} a=${aNoEnrol.status} qNull=${qNullCoh.data} jNull=${jNullCoh.status}`
    );
  }

  // AS05: Eligible active Student, COHORT_ONLY, inactive enrolment (CANCELLED / WITHDRAWN) -> Denied
  {
    const h = createRealIntegrationHarness({
      session: {
        user: { id: 'auth_stu_inactive_enrol', email: 'sinact@clasptek.org', user_metadata: {} },
        role: 'Student',
        tenantId: 'ten_a',
      },
    });
    const jCancelled = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-cohort-1' }) });
    const jWithdrawn = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-cohort-2' }) });
    const aCancelled = await h.actionRoute.GET({ url: 'http://localhost/api/meetings/action?publicId=mtg-cohort-1' });
    assert(
      'AS05-COHORT-ONLY-INACTIVE-ENROLMENT-DENIED',
      'Student with only CANCELLED or WITHDRAWN enrolment is denied COHORT_ONLY meetings via real getMeetingById -> join (404) & action (404)',
      jCancelled.status === 404 && jWithdrawn.status === 404 && aCancelled.status === 404,
      `cancelled=${jCancelled.status} withdrawn=${jWithdrawn.status} act=${aCancelled.status}`
    );
  }

  // AS06: Student from another tenant -> Denied on ALL_STUDENTS
  {
    const h = createRealIntegrationHarness({
      session: {
        user: { id: 'auth_stu_ten_b', email: 'sb@other.org', user_metadata: {} },
        role: 'Student',
        tenantId: 'ten_b',
      },
    });
    const qCross = await h.realQueries.getMeetingById('mtg-all-nocohort');
    const jCross = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-all-nocohort' }) });
    const aCross = await h.actionRoute.GET({ url: 'http://localhost/api/meetings/action?publicId=mtg-all-nocohort' });
    assert(
      'AS06-CROSS-TENANT-STUDENT-DENIED',
      'Student from Tenant B is denied Tenant A ALL_STUDENTS meeting across getMeetingById (null), join (404), action (404)',
      qCross.data === null && jCross.status === 404 && aCross.status === 404,
      `q=${qCross.data} j=${jCross.status} a=${aCross.status}`
    );
  }

  // AS07: Suspended / withdrawn Student & suspended tenant_membership -> Denied on ALL_STUDENTS
  {
    const hSusp = createRealIntegrationHarness({
      session: {
        user: { id: 'auth_stu_suspended', email: 'susp@clasptek.org', user_metadata: {} },
        role: 'Student',
        tenantId: 'ten_a',
      },
    });
    const jSusp = await hSusp.joinRoute.POST({ json: async () => ({ publicId: 'mtg-all-nocohort' }) });
    const aSusp = await hSusp.actionRoute.GET({ url: 'http://localhost/api/meetings/action?publicId=mtg-all-nocohort' });
    const lSusp = await hSusp.realQueries.getMeetings();

    const hWithd = createRealIntegrationHarness({
      session: {
        user: { id: 'auth_stu_withdrawn', email: 'wd@clasptek.org', user_metadata: {} },
        role: 'Student',
        tenantId: 'ten_a',
      },
    });
    const jWithd = await hWithd.joinRoute.POST({ json: async () => ({ publicId: 'mtg-all-nocohort' }) });

    // Real lib/auth/server.ts getAuthoritativeSession with suspended tenant_membership
    const hMemSusp = createRealIntegrationHarness({
      useRealAuthServer: true,
      authUser: { id: 'auth_stu_suspended_membership', email: 'memsusp@clasptek.org' },
    });
    const jMemSusp = await hMemSusp.joinRoute.POST({ json: async () => ({ publicId: 'mtg-all-nocohort' }) });
    const aMemSusp = await hMemSusp.actionRoute.GET({ url: 'http://localhost/api/meetings/action?publicId=mtg-all-nocohort' });

    assert(
      'AS07-SUSPENDED-INACTIVE-STUDENT-DENIED',
      'SUSPENDED/WITHDRAWN student records (404, list=[]) and suspended tenant_memberships via real getAuthoritativeSession (401) are denied ALL_STUDENTS',
      jSusp.status === 404 &&
        aSusp.status === 404 &&
        lSusp.data.length === 0 &&
        jWithd.status === 404 &&
        jMemSusp.status === 401 &&
        aMemSusp.status === 401,
      `susp=${jSusp.status}/${aSusp.status}/list=${lSusp.data.length} wd=${jWithd.status} memSusp=${jMemSusp.status}/${aMemSusp.status}`
    );
  }

  // AS08: Staff, Finance Staff, Finance Viewer -> Denied on ALL_STUDENTS
  {
    const deniedRoles = ['Staff', 'Finance Staff', 'Finance Viewer'];
    let allDenied = true;
    const details = [];
    for (const role of deniedRoles) {
      const h = createRealIntegrationHarness({
        session: { user: { id: `auth_${role}`, email: `${role}@clasptek.org`, user_metadata: {} }, role, tenantId: 'ten_a' },
      });
      const q = await h.realQueries.getMeetingById('mtg-all-nocohort');
      const l = await h.realQueries.getMeetings();
      const j = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-all-nocohort' }) });
      const a = await h.actionRoute.GET({ url: 'http://localhost/api/meetings/action?publicId=mtg-all-nocohort' });
      const ok = q.data === null && l.data.length === 0 && j.status === 404 && a.status === 404;
      if (!ok) allDenied = false;
      details.push(`${role}:q=${Boolean(q.data)}/l=${l.data.length}/j=${j.status}/a=${a.status}`);
    }
    assert(
      'AS08-STAFF-AND-FINANCE-STAFF-DENIED',
      'Staff, Finance Staff, and Finance Viewer remain denied on ALL_STUDENTS across getMeetingById, getMeetings, join, and action',
      allDenied,
      details.join('; ')
    );
  }

  // AS09: Finance Manager RBAC boundary preserved (meeting admin preserved per Step C #7; guest waiting-room strictly 403)
  {
    const h = createRealIntegrationHarness({
      session: {
        user: { id: 'auth_fm_1', email: 'fm@clasptek.org', user_metadata: { full_name: 'Finance Manager' } },
        role: 'Finance Manager',
        tenantId: 'ten_a',
      },
    });
    const qAll = await h.realQueries.getMeetingById('mtg-all-nocohort');
    const qCoh = await h.realQueries.getMeetingById('mtg-cohort-1');
    const jAll = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-all-nocohort' }) });
    const gList = await h.guestListRoute.GET({ url: 'http://localhost/api/meetings/guest/requests?publicId=mtg-all-nocohort' });
    const gDec = await h.guestDecRoute.POST({
      json: async () => ({ requestId: 'greq_1', decision: 'APPROVE', publicId: 'mtg-all-nocohort' }),
    });
    assert(
      'AS09-FINANCE-MANAGER-BOUNDARY-PRESERVED',
      'Finance Manager preserves existing meeting admin permissions (Step C #7: getMeetingById/join 200 on both scopes) while remaining strictly 403 DENIED on guest waiting-room routes',
      qAll.data?.id === 'mtg_all_nocohort' &&
        qCoh.data?.id === 'mtg_cohort_1' &&
        jAll.status === 200 &&
        jAll.body.isHost === true &&
        gList.status === 403 &&
        gDec.status === 403,
      `qAll=${Boolean(qAll.data)} qCoh=${Boolean(qCoh.data)} j=${jAll.status} gList=${gList.status} gDec=${gDec.status}`
    );
  }

  // AS10: PUBLIC_TOKEN valid & invalid/expired paths unchanged AND NOT converted into ALL_STUDENTS
  {
    // Unenrolled Student cannot bypass via getMeetingById/join on PUBLIC_TOKEN
    const hStu = createRealIntegrationHarness({
      session: { user: { id: 'auth_stu_no_enrol', email: 's1@clasptek.org', user_metadata: {} }, role: 'Student', tenantId: 'ten_a' },
    });
    const qPubStu = await hStu.realQueries.getMeetingById('mtg-public-tok');
    const jPubStu = await hStu.joinRoute.POST({ json: async () => ({ publicId: 'mtg-public-tok' }) });

    // Unauthenticated guest valid request -> valid status -> invalid token (404) -> expired request (EXPIRED)
    const hGuest = createRealIntegrationHarness({ session: null });
    const rCreate = await hGuest.guestReqRoute.POST({
      json: async () => ({
        publicId: 'mtg-public-tok',
        guestName: 'External Speaker',
        guestEmail: 'speaker@partner.org',
      }),
    });
    const rStatusValid = await hGuest.guestStatusRoute.GET({
      url: `http://localhost/api/meetings/guest/status?requestId=${rCreate.body.requestId}&requestToken=${rCreate.body.requestToken}`,
    });
    const rStatusBadTok = await hGuest.guestStatusRoute.GET({
      url: `http://localhost/api/meetings/guest/status?requestId=${rCreate.body.requestId}&requestToken=wrong_token`,
    });
    // Expire the persisted row to verify expired path
    hGuest.db.meeting_guest_requests[0].expires_at = new Date(Date.now() - 60_000).toISOString();
    const rStatusExpired = await hGuest.guestStatusRoute.GET({
      url: `http://localhost/api/meetings/guest/status?requestId=${rCreate.body.requestId}&requestToken=${rCreate.body.requestToken}`,
    });

    assert(
      'AS10-PUBLIC-TOKEN-COMPATIBILITY-UNCHANGED',
      'PUBLIC_TOKEN is not converted into ALL_STUDENTS for unenrolled Students (404) while existing guest request/status valid, invalid-token (404), and expired paths remain intact',
      qPubStu.data === null &&
        jPubStu.status === 404 &&
        rCreate.status === 200 &&
        rCreate.body.status === 'PENDING' &&
        rStatusValid.status === 200 &&
        rStatusValid.body.status === 'PENDING' &&
        rStatusBadTok.status === 404 &&
        rStatusExpired.status === 200 &&
        rStatusExpired.body.status === 'EXPIRED' &&
        !rStatusExpired.body.token,
      `stuQ=${qPubStu.data} stuJ=${jPubStu.status} create=${rCreate.status} valid=${rStatusValid.body?.status} badTok=${rStatusBadTok.status} exp=${rStatusExpired.body?.status}`
    );
  }

  // AS11: Unauthenticated callers denied across getMeetingById, getMeetings, join, action
  {
    const h = createRealIntegrationHarness({ session: null });
    const q = await h.realQueries.getMeetingById('mtg-all-nocohort');
    const l = await h.realQueries.getMeetings();
    const j = await h.joinRoute.POST({ json: async () => ({ publicId: 'mtg-all-nocohort' }) });
    const a = await h.actionRoute.GET({ url: 'http://localhost/api/meetings/action?publicId=mtg-all-nocohort' });
    assert(
      'AS11-UNAUTHENTICATED-DENIED',
      'Unauthenticated caller is rejected across getMeetingById, getMeetings, join (401), and action (401) for ALL_STUDENTS',
      q.data === null && l.data.length === 0 && Boolean(l.error) && j.status === 401 && a.status === 401,
      `q=${q.data} lErr=${l.error} j=${j.status} a=${a.status}`
    );
  }

  // ---------------------------------------------------------------------------
  // 2. REAL getMeetings() LIST VISIBILITY & QUERY SCOPING VERIFICATION
  // ---------------------------------------------------------------------------
  console.log('\n[2] Real getMeetings() List Visibility & Bounded Query Verification');

  // GL01: Eligible Student with zero cohort enrolments sees only tenant ALL_STUDENTS meetings via bounded .eq filter
  {
    const h = createRealIntegrationHarness({
      session: { user: { id: 'auth_stu_no_enrol', email: 's1@clasptek.org', user_metadata: {} }, role: 'Student', tenantId: 'ten_a' },
    });
    const res = await h.realQueries.getMeetings();
    const ids = res.data.map((m) => m.id).sort();
    const mtgQueries = h.supabase.queryLog.filter((q) => q.table === 'meetings');
    const hasBoundedEq = mtgQueries.length === 1 && mtgQueries[0].filters.some((f) => f.op === 'eq' && f.col === 'participant_access' && f.val === 'ALL_STUDENTS');
    assert(
      'GL01-STUDENT-NO-ENROLMENT-LIST',
      'getMeetings() returns only Tenant A ALL_STUDENTS meetings for unenrolled active Student using a single bounded participant_access filter (no cross-tenant, no COHORT_ONLY, no PUBLIC_TOKEN)',
      res.error === null &&
        JSON.stringify(ids) === JSON.stringify(['mtg_all_diffcohort', 'mtg_all_nocohort']) &&
        hasBoundedEq,
      `ids=${JSON.stringify(ids)} mtgQueries=${mtgQueries.length} bounded=${hasBoundedEq}`
    );
  }

  // GL02: Eligible Student enrolled in coh_1 (and WITHDRAWN from coh_2) sees ALL_STUDENTS + coh_1 COHORT_ONLY via single .or filter
  {
    const h = createRealIntegrationHarness({
      session: { user: { id: 'auth_stu_coh1', email: 'sc1@clasptek.org', user_metadata: {} }, role: 'Student', tenantId: 'ten_a' },
    });
    const res = await h.realQueries.getMeetings();
    const ids = res.data.map((m) => m.id).sort();
    const mtgQueries = h.supabase.queryLog.filter((q) => q.table === 'meetings');
    const hasSingleOr =
      mtgQueries.length === 1 &&
      mtgQueries[0].filters.some(
        (f) => f.op === 'or' && f.expr === 'participant_access.eq.ALL_STUDENTS,cohort_id.in.(coh_1)'
      );
    assert(
      'GL02-STUDENT-ENROLLED-LIST',
      'getMeetings() returns Tenant A ALL_STUDENTS + actively enrolled coh_1 COHORT_ONLY (excluding WITHDRAWN coh_2, PUBLIC_TOKEN, and Tenant B) in one scoped DB query',
      res.error === null &&
        JSON.stringify(ids) === JSON.stringify(['mtg_all_diffcohort', 'mtg_all_nocohort', 'mtg_cohort_1']) &&
        hasSingleOr,
      `ids=${JSON.stringify(ids)} mtgQueries=${mtgQueries.length} singleOr=${hasSingleOr}`
    );
  }

  // GL03: Non-Student roles (Facilitator DEC-2 isolation & Super Admin tenant isolation) preserved in getMeetings()
  {
    const hFac = createRealIntegrationHarness({
      session: { user: { id: 'auth_fac_1', email: 'fac1@clasptek.org', user_metadata: {} }, role: 'Facilitator', tenantId: 'ten_a' },
    });
    const rFac = await hFac.realQueries.getMeetings();
    const facQueriedTables = hFac.supabase.queryLog.map((q) => q.table);
    const facIds = rFac.data.map((m) => m.id);
    const facDec2Clean = !facQueriedTables.includes('students') && !facQueriedTables.includes('enquiries') && !facQueriedTables.includes('crm_intake_applications');

    const hSa = createRealIntegrationHarness({
      session: { user: { id: 'auth_sa', email: 'sa@clasptek.org', user_metadata: {} }, role: 'Super Admin', tenantId: 'ten_a' },
    });
    const rSa = await hSa.realQueries.getMeetings();
    const saHasCrossTenant = rSa.data.some((m) => m.tenantId !== 'ten_a');

    assert(
      'GL03-NON-STUDENT-LIST-PRESERVED',
      'getMeetings() preserves Facilitator 3-source scoping with zero students/enquiries queries (DEC-2) and Super Admin strict tenant isolation',
      rFac.error === null &&
        !facIds.includes('mtg_cohort_2') &&
        !facIds.includes('mtg_ten_b_all') &&
        facIds.includes('mtg_cohort_1') &&
        facDec2Clean &&
        rSa.error === null &&
        rSa.data.length === 6 &&
        !saHasCrossTenant,
      `facIds=${JSON.stringify(facIds)} dec2=${facDec2Clean} saCount=${rSa.data.length} cross=${saHasCrossTenant}`
    );
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log('\n========================================================================');
  console.log(` PHASE 2B.6.66 (AUTH-27) RESULT: ${passed} PASSED / ${failed} FAILED (TOTAL ${results.length})`);
  console.log('========================================================================');
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('UNHANDLED ERROR:', err);
  process.exit(1);
});
