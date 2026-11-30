/**
 * scripts/test_meetings_oauth_contract_offline.js
 * Phase 2B.6.64 (AUTH-25 / R-11) — OAuth CJS Contract, Google Calendar Export,
 * Student participantAccess, Calendar Cancellation, and ShareMeetingModal Hook-Order Suite
 *
 * Self-contained offline suite (zero Markdown report dependencies, zero DB/network calls).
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

function loadTsModule(relPath, mockMap = {}) {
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

  const mod = { exports: {} };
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
            return loadTsModule(path.relative(ROOT, c), mockMap);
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
            return loadTsModule(path.relative(ROOT, c), mockMap);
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

async function run() {
  console.log('========================================================================');
  console.log(' CLASPTEK PHASE 2B.6.64 (AUTH-25) — OAUTH CJS & CALENDAR CONTRACT SUITE');
  console.log('========================================================================');

  // ---------------------------------------------------------------------------
  // 1. REAL api/_lib/google-oauth-config.js RUNTIME EXPORT & HYGIENE CONTRACT
  // ---------------------------------------------------------------------------
  console.log('\n[1] OAuth CJS Runtime Export & Quarantine Separation Contract');
  const oauthPath = path.join(ROOT, 'api/_lib/google-oauth-config.js');
  const oauthSrc = fs.readFileSync(oauthPath, 'utf8');
  const oauthMod = require(oauthPath);

  const requiredRuntimeExports = [
    'refreshAccessToken',
    'getTenantCentralDriveConnection',
    'httpsRequest',
    'isPreviewEnvironment',
    'assertOAuthInitiationAllowed',
    'resolveAuthoritativeRootFolder',
    'findExistingDriveFile',
    'verifyGoogleDriveFolder',
    'uploadFileToGoogleDrive',
    'validateSupabaseUrlGuard',
    'isVerifiedProductionEnvironment',
    'isPreviewOrStagingEnvironment',
    'encodeRedirectTarget',
    'decodeRedirectTarget',
    'setTestHttpsInterceptor',
    'setTestPersistFailure',
    'extractSupabaseTokenFromCookies',
    'validateReturnUrl',
    'appendQueryParams',
  ];
  const missingExports = requiredRuntimeExports.filter((k) => typeof oauthMod[k] !== 'function');
  assert(
    'OAUTH-01-EXPORTS',
    'Real api/_lib/google-oauth-config.js exports refreshAccessToken, deployment-aware guards, and all 7 newer origin/main OAuth helpers',
    missingExports.length === 0,
    `missing=[${missingExports.join(', ')}]`
  );

  assert(
    'OAUTH-02-NO-QUARANTINE-GUARD',
    'api/_lib/google-oauth-config.js has ZERO dependency on lib/supabase/project-identity-guard.cjs and file is absent from clean branch',
    !oauthSrc.includes('project-identity-guard.cjs') &&
      !fs.existsSync(path.join(ROOT, 'lib/supabase/project-identity-guard.cjs')),
    'project-identity-guard.cjs reference or file detected'
  );

  // Scan every reconciled meeting TS file to prove zero getValidAccessToken calls and zero parallel calendar imports
  const meetingFilesToScan = [
    'lib/meetings/google-meet-url.ts',
    'lib/meetings/provider-readiness.ts',
    'lib/meetings/google-meet.ts',
    'lib/meetings/queries.ts',
    'lib/meetings/recording-service.ts',
    'lib/meetings/guest-decision-core.ts',
    'lib/meetings/guest-requests.ts',
    'app/api/meetings/create/route.ts',
    'app/api/meetings/action/route.ts',
    'app/api/meetings/join/route.ts',
    'app/api/meetings/invite/route.ts',
    'app/api/meetings/guest/request/route.ts',
    'app/api/meetings/guest/requests/route.ts',
    'app/api/meetings/guest/decision/route.ts',
    'app/api/meetings/guest/status/route.ts',
    'components/meetings/ShareMeetingModal.tsx',
  ];

  const badGvat = [];
  const badParallelCal = [];
  const unknownGoogleConfigProps = [];

  for (const rel of meetingFilesToScan) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (/\bgetValidAccessToken\b/.test(src)) badGvat.push(rel);
    if (/google-calendar|calendar-sync/.test(src)) badParallelCal.push(rel);
    const reProp = /\bgoogleConfig\.([A-Za-z0-9_]+)\s*\(/g;
    let m;
    while ((m = reProp.exec(src))) {
      const prop = m[1];
      if (typeof oauthMod[prop] !== 'function') {
        unknownGoogleConfigProps.push(`${rel}:${prop}`);
      }
    }
  }

  assert(
    'OAUTH-03-NO-GETVALIDACCESSTOKEN',
    'Zero getValidAccessToken references remain in reconciled meeting implementation',
    badGvat.length === 0,
    `found in [${badGvat.join(', ')}]`
  );

  assert(
    'OAUTH-04-NO-PARALLEL-CALENDAR-STACK',
    'Zero google-calendar.ts / calendar-sync.ts files or imports exist in clean release branch',
    badParallelCal.length === 0 &&
      !fs.existsSync(path.join(ROOT, 'lib/meetings/google-calendar.ts')) &&
      !fs.existsSync(path.join(ROOT, 'lib/meetings/calendar-sync.ts')),
    `imports=[${badParallelCal.join(', ')}]`
  );

  assert(
    'OAUTH-05-ALL-GOOGLECONFIG-CALLS-EXIST',
    'Every googleConfig.<fn>() called across all reconciled meeting TS modules exists as a function on real api/_lib/google-oauth-config.js',
    unknownGoogleConfigProps.length === 0,
    `missing=[${unknownGoogleConfigProps.join(', ')}]`
  );

  // ---------------------------------------------------------------------------
  // 2. GOOGLE CALENDAR EXPORTS & calendar-status/route.ts INTEGRATION
  // ---------------------------------------------------------------------------
  console.log('\n[2] Google Calendar Exports & calendar-status/route.ts Integration');
  const gmeetMod = loadTsModule('lib/meetings/google-meet.ts', {});

  assert(
    'CAL-01-FOUR-EXPORTS-PRESENT',
    'lib/meetings/google-meet.ts preserves all 4 origin/main Calendar exports plus canonical URL exports',
    typeof gmeetMod.isGoogleCalendarIntegrationEnabled === 'function' &&
      typeof gmeetMod.deleteGoogleCalendarEvent === 'function' &&
      typeof gmeetMod.GOOGLE_CALENDAR_SCOPE === 'string' &&
      typeof gmeetMod.GOOGLE_CALENDAR_EVENTS_ENDPOINT === 'string' &&
      typeof gmeetMod.isValidGoogleMeetUrl === 'function' &&
      typeof gmeetMod.normalizeGoogleMeetUrl === 'function' &&
      gmeetMod.GOOGLE_MEET_URL_REGEX instanceof RegExp
  );

  // Test isGoogleCalendarIntegrationEnabled fail-closed & verified environment behavior
  const savedEnv = { ...process.env };
  try {
    // Unverified local env -> must fail closed (false) even if flag is true
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.CLASPTEK_ENV;
    delete process.env.NEXT_PUBLIC_VERCEL_ENV;
    delete process.env.NEXT_PUBLIC_CLASPTEK_ENV;
    process.env.GOOGLE_CALENDAR_INTEGRATION_ENABLED = 'true';
    process.env.STAGING_GOOGLE_CALENDAR_ENABLED = 'true';
    const localResult = gmeetMod.isGoogleCalendarIntegrationEnabled();

    // Preview/Staging with STAGING_GOOGLE_CALENDAR_ENABLED=true -> true; false -> false
    process.env.VERCEL_ENV = 'preview';
    process.env.STAGING_GOOGLE_CALENDAR_ENABLED = 'true';
    const stagingTrue = gmeetMod.isGoogleCalendarIntegrationEnabled();
    process.env.STAGING_GOOGLE_CALENDAR_ENABLED = 'false';
    const stagingFalse = gmeetMod.isGoogleCalendarIntegrationEnabled();

    // Conflicting markers (VERCEL_ENV=preview + CLASPTEK_ENV=production) -> fail closed (false)
    process.env.CLASPTEK_ENV = 'production';
    process.env.STAGING_GOOGLE_CALENDAR_ENABLED = 'true';
    process.env.GOOGLE_CALENDAR_INTEGRATION_ENABLED = 'true';
    const conflictFalse = gmeetMod.isGoogleCalendarIntegrationEnabled();

    assert(
      'CAL-02-ENV-GUARD-FAIL-CLOSED',
      'isGoogleCalendarIntegrationEnabled fails closed on unverified/conflicting env and honors STAGING_GOOGLE_CALENDAR_ENABLED in preview',
      localResult === false && stagingTrue === true && stagingFalse === false && conflictFalse === false,
      `local=${localResult} stagingTrue=${stagingTrue} stagingFalse=${stagingFalse} conflict=${conflictFalse}`
    );
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  }

  // Test deleteGoogleCalendarEvent runtime behavior with injected transport & refreshAccessToken
  {
    let refreshCalled = false;
    let deletedUrl = '';
    const mockOauth = {
      getTenantCentralDriveConnection: async () => ({
        access_token: 'expired_tok',
        refresh_token: 'ref_tok_123',
        expiry_date: '2020-01-01T00:00:00.000Z',
        status: 'CONNECTED',
      }),
      refreshAccessToken: async () => {
        refreshCalled = true;
        return { accessToken: 'fresh_tok_456', access_token: 'fresh_tok_456', expiresIn: 3600 };
      },
    };
    const gmeetDelMod = loadTsModule('lib/meetings/google-meet.ts', {
      '../../api/_lib/google-oauth-config': mockOauth,
    });
    const ok204 = await gmeetDelMod.deleteGoogleCalendarEvent({
      tenantId: 'ten_1',
      eventId: 'evt_abc',
      transport: async (url) => {
        deletedUrl = url;
        return { status: 204, body: {} };
      },
    });
    const fail500 = await gmeetDelMod.deleteGoogleCalendarEvent({
      tenantId: 'ten_1',
      eventId: 'evt_abc',
      transport: async () => ({ status: 500, body: { error: 'boom' } }),
    });
    const failNet = await gmeetDelMod.deleteGoogleCalendarEvent({
      tenantId: 'ten_1',
      eventId: 'evt_abc',
      transport: async () => {
        throw new Error('ECONNRESET');
      },
    });
    assert(
      'CAL-03-DELETE-EVENT-RUNTIME',
      'deleteGoogleCalendarEvent refreshes expired token via refreshAccessToken, returns true on 204, and fails closed (false) on 500/network error',
      ok204 === true &&
        refreshCalled === true &&
        deletedUrl.endsWith('/evt_abc') &&
        fail500 === false &&
        failNet === false,
      `ok204=${ok204} refreshCalled=${refreshCalled} deletedUrl=${deletedUrl} fail500=${fail500} failNet=${failNet}`
    );
  }

  // Test real app/api/meetings/calendar-status/route.ts loads & executes with reconciled google-meet.ts
  {
    const calStatusRoute = loadTsModule('app/api/meetings/calendar-status/route.ts', {
      '@/lib/auth/server': {
        requireAuth: async () => ({
          session: { user: { id: 'usr_sa' }, role: 'Super Admin', tenantId: 'ten_1' },
          errorResponse: null,
        }),
      },
      '@/api/_lib/google-oauth-config': {
        getTenantCentralDriveConnection: async () => ({
          status: 'CONNECTED',
          scope: 'https://www.googleapis.com/auth/calendar.events',
          google_email: 'calendar@clasptek.org',
        }),
      },
    });
    const calRes = await calStatusRoute.GET({ headers: { get: () => '' }, url: 'http://localhost/api/meetings/calendar-status' });
    assert(
      'CAL-04-CALENDAR-STATUS-ROUTE',
      'app/api/meetings/calendar-status/route.ts imports and executes isGoogleCalendarIntegrationEnabled cleanly',
      calRes.status === 200 &&
        calRes.body.connected === true &&
        calRes.body.hasCalendarScope === true &&
        typeof calRes.body.featureFlagEnabled === 'boolean',
      `status=${calRes.status} body=${JSON.stringify(calRes.body)}`
    );
  }

  // ---------------------------------------------------------------------------
  // 3. STUDENT participantAccess (ALL_STUDENTS vs COHORT_ONLY) IN join/route.ts
  // ---------------------------------------------------------------------------
  console.log('\n[3] Student participantAccess (ALL_STUDENTS vs COHORT_ONLY) Join Scoping');
  {
    const makeJoinHarness = ({ studentId, enrolled, meetingOverrides }) => {
      const meeting = {
        id: 'mtg_join_1',
        publicId: 'mtg-join-pub-1',
        tenantId: 'ten_1',
        cohortId: 'coh_1',
        title: 'Cohort Class',
        status: 'LIVE',
        sfuProvider: 'livekit',
        participantAccess: 'COHORT_ONLY',
        recordingStatus: 'NOT_STARTED',
        recordingMetadata: {},
        ...meetingOverrides,
      };
      const supabaseMock = {
        from: (table) => ({
          select: () => {
            const chain = {
              eq: () => chain,
              not: () => chain,
              maybeSingle: async () => {
                if (table === 'students') return { data: studentId ? { id: studentId } : null, error: null };
                if (table === 'enrolments') return { data: enrolled ? { id: 'enr_1' } : null, error: null };
                return { data: null, error: null };
              },
            };
            return chain;
          },
        }),
      };
      return loadTsModule('app/api/meetings/join/route.ts', {
        '@/lib/auth/server': {
          getAuthoritativeSession: async () => ({
            user: { id: 'auth_stu_1', email: 'student@example.com', user_metadata: { full_name: 'Student One' } },
            role: 'Student',
            tenantId: 'ten_1',
          }),
        },
        '@/lib/supabase/server': { createServerClient: async () => supabaseMock },
        '@/lib/meetings/queries': {
          getMeetingById: async () => ({ data: meeting, error: null }),
          updateMeetingStatus: async () => ({ success: true }),
          verifyFacilitatorMeetingAccess: async () => ({ authorized: false }),
        },
        '@/lib/meetings/sfu': {
          getSFUService: () => ({
            generateParticipantToken: async () => ({ token: 'tok_stu_1', serverUrl: 'wss://lk.example.com' }),
          }),
        },
        '@/lib/meetings/recording-service': {
          registerMeetingParticipant: async () => ({ canPublish: true, requiresConsent: false }),
        },
      });
    };

    const rAllStudents = await makeJoinHarness({
      studentId: 'stu_1',
      enrolled: false,
      meetingOverrides: { participantAccess: 'ALL_STUDENTS', cohortId: null },
    }).POST({ json: async () => ({ publicId: 'mtg-join-pub-1' }) });

    const rCohortUnenrolled = await makeJoinHarness({
      studentId: 'stu_1',
      enrolled: false,
      meetingOverrides: { participantAccess: 'COHORT_ONLY', cohortId: 'coh_1' },
    }).POST({ json: async () => ({ publicId: 'mtg-join-pub-1' }) });

    const rNoStudentProfile = await makeJoinHarness({
      studentId: null,
      enrolled: false,
      meetingOverrides: { participantAccess: 'ALL_STUDENTS', cohortId: null },
    }).POST({ json: async () => ({ publicId: 'mtg-join-pub-1' }) });

    assert(
      'JOIN-01-STUDENT-ACCESS-SCOPING',
      'join/route.ts allows tenant Student with valid students.id into ALL_STUDENTS, denies unenrolled Student in COHORT_ONLY, and denies missing student profile',
      rAllStudents.status === 200 &&
        rAllStudents.body.token === 'tok_stu_1' &&
        rCohortUnenrolled.status === 403 &&
        rNoStudentProfile.status === 403,
      `allStudents=${rAllStudents.status} cohortUnenrolled=${rCohortUnenrolled.status} noProfile=${rNoStudentProfile.status}`
    );
  }

  // ---------------------------------------------------------------------------
  // 4. action/route.ts CALENDAR CANCELLATION / DELETION CONTRACT
  // ---------------------------------------------------------------------------
  console.log('\n[4] action/route.ts Calendar Cancellation / Deletion Contract');
  {
    const makeAction = (role, deleteMeetingSafe) =>
      loadTsModule('app/api/meetings/action/route.ts', {
        '@/lib/auth/server': {
          getAuthoritativeSession: async () => ({
            user: { id: 'usr_1', email: 'actor@example.com' },
            role,
            tenantId: 'ten_1',
          }),
        },
        '@/lib/supabase/server': { createServerClient: async () => ({}) },
        '@/lib/meetings/queries': {
          getMeetingById: async () => ({ data: null, error: null }),
          updateMeetingStatus: async () => ({ success: true }),
          checkMeetingDependencies: async () => ({ canDelete: true, dependencies: [] }),
          deleteMeetingSafe,
          verifyFacilitatorMeetingAccess: async () => ({ authorized: true }),
        },
      });

    const rOk = await makeAction('Super Admin', async () => ({
      success: true,
      error: null,
      calendarDeleted: true,
    })).POST({
      url: 'http://localhost/api/meetings/action',
      json: async () => ({ action: 'CANCEL_MEETING', meetingId: 'mtg_1' }),
    });

    const rCalFail = await makeAction('Super Admin', async () => ({
      success: false,
      error: 'CALENDAR_EVENT_DELETION_FAILED',
      message: 'Calendar API error',
      calendarDeleted: false,
    })).POST({
      url: 'http://localhost/api/meetings/action',
      json: async () => ({ action: 'DELETE_MEETING', meetingId: 'mtg_1' }),
    });

    const rFacDenied = await makeAction('Facilitator', async () => ({
      success: true,
      error: null,
      calendarDeleted: true,
    })).POST({
      url: 'http://localhost/api/meetings/action',
      json: async () => ({ action: 'CANCEL_MEETING', meetingId: 'mtg_1' }),
    });

    assert(
      'ACT-01-CALENDAR-DELETE-CONTRACT',
      'action/route.ts preserves calendarDeleted:true, returns 502 on CALENDAR_EVENT_DELETION_FAILED, and denies Facilitator cancellation with 403',
      rOk.status === 200 &&
        rOk.body.calendarDeleted === true &&
        rCalFail.status === 502 &&
        rCalFail.body.error === 'CALENDAR_EVENT_DELETION_FAILED' &&
        rFacDenied.status === 403,
      `ok=${rOk.status}/${rOk.body.calendarDeleted} calFail=${rCalFail.status}/${rCalFail.body.error} fac=${rFacDenied.status}`
    );
  }

  // ---------------------------------------------------------------------------
  // 5. DEC-63-03: ShareMeetingModal REACT HOOK-ORDER STABILITY (null -> Meeting)
  // ---------------------------------------------------------------------------
  console.log('\n[5] DEC-63-03 ShareMeetingModal React Hook-Order Stability');
  {
    const hookCallsPerRender = [];
    let currentHooks = [];
    const mockReact = {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      Fragment: Symbol('Fragment'),
      useState: (init) => {
        currentHooks.push('useState');
        return [typeof init === 'function' ? init() : init, () => {}];
      },
      useEffect: () => {
        currentHooks.push('useEffect');
      },
    };
    const modalMod = loadTsModule('components/meetings/ShareMeetingModal.tsx', {
      react: mockReact,
    });

    // Render 1: meeting === null
    currentHooks = [];
    const outNull = modalMod.ShareMeetingModal({ meeting: null, onClose: () => {} });
    hookCallsPerRender.push([...currentHooks]);

    // Render 2: meeting === valid Google Meet object (uppercase provider normalization)
    currentHooks = [];
    const outMeeting = modalMod.ShareMeetingModal({
      meeting: {
        id: 'mtg_gm_1',
        publicId: 'mtg-gm-pub-1',
        tenantId: 'ten_1',
        title: 'Live Google Meet',
        scheduledStart: '2026-12-01T10:00:00.000Z',
        scheduledEnd: '2026-12-01T11:00:00.000Z',
        status: 'SCHEDULED',
        sfuProvider: 'GOOGLE_MEET',
        providerRoomUrl: 'https://meet.google.com/abc-defg-hij',
        participantAccess: 'COHORT_ONLY',
        settings: {},
        recordingEnabled: false,
        recordingStatus: 'NOT_STARTED',
        recordingMetadata: {},
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
      },
      onClose: () => {},
    });
    hookCallsPerRender.push([...currentHooks]);

    assert(
      'MODAL-01-HOOK-ORDER-STABLE',
      'DEC-63-03: ShareMeetingModal executes identical hook sequence on null -> Meeting transition (zero hooks after early return)',
      outNull === null &&
        outMeeting !== null &&
        JSON.stringify(hookCallsPerRender[0]) === JSON.stringify(hookCallsPerRender[1]) &&
        hookCallsPerRender[0].length >= 8,
      `nullHooks=${JSON.stringify(hookCallsPerRender[0])} meetingHooks=${JSON.stringify(hookCallsPerRender[1])}`
    );
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log('\n========================================================================');
  console.log(` SUMMARY: ${passed} passed, ${failed} failed (total ${results.length})`);
  console.log('========================================================================');
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('UNHANDLED ERROR:', err);
  process.exit(1);
});
