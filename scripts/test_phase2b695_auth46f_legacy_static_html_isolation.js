/**
 * scripts/test_phase2b695_auth46f_legacy_static_html_isolation.js
 *
 * CLASPTEK Phase 2B.6.95 (AUTH-46F) — Legacy Static HTML Production Fallback Remediation Suite
 *
 * CLASSIFICATION: STRICTLY OFFLINE / MOCKED UNIT, DOM & STATIC REGRESSION SUITE.
 * - Executes the REAL inline JavaScript extracted from all four legacy HTML files
 *   (public/index.html, index.html, clasptek_invoice_system.html, public/clasptek_invoice_system.html)
 *   together with the real runtime-config.js stubs in an isolated Node vm sandbox.
 * - Zero outbound network calls, zero live Supabase connections, zero SQL execution.
 * - Does NOT prove live Vercel Dashboard or live Supabase runtime behavior.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const PROD_REF = 'logaawoigfxnisimfatf';
const STAGING_REF = 'dwhjoiebzwnjdpcvcwvs';
const PROD_URL = `https://${PROD_REF}.supabase.co`;
const STAGING_URL = `https://${STAGING_REF}.supabase.co`;
const UNKNOWN_URL = 'https://unauthorizedproject999.supabase.co';
const MOCK_PUBLIC_KEY = 'sb_publishable_mock_auth46f_public_key_value';
const MOCK_PUBLIC_KEY_ALT = 'sb_publishable_mock_auth46f_divergent_key_value';

const HTML_FILES = [
  { rel: 'public/index.html', runtimeConfigRel: 'public/runtime-config.js' },
  { rel: 'index.html', runtimeConfigRel: 'runtime-config.js' },
  { rel: 'clasptek_invoice_system.html', runtimeConfigRel: 'runtime-config.js' },
  { rel: 'public/clasptek_invoice_system.html', runtimeConfigRel: 'public/runtime-config.js' },
];

function extractMetaMap(html) {
  const map = new Map();
  const re = /<meta\s+name=["']([^"']+)["']\s+content=["']([^"']*)["']\s*\/?>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    map.set(m[1], m[2]);
  }
  return map;
}

function extractInlineScript(html, label) {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.strictEqual(matches.length, 1, `${label} must contain exactly 1 inline <script> block`);
  return matches[0][1];
}

function makeJwtWithPayload(payloadObj) {
  const hdr = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  return `${hdr}.${body}.mocksignature`;
}

/**
 * Loads a real legacy HTML file into a realistic browser-like vm sandbox,
 * executing runtime-config.js BEFORE the inline script (mirroring <head> load order).
 */
function loadLegacyHtmlHarness(relHtmlPath, options = {}) {
  const fullHtmlPath = path.join(ROOT, relHtmlPath);
  const html = fs.readFileSync(fullHtmlPath, 'utf8');
  const inlineJs = extractInlineScript(html, relHtmlPath);
  const metaMap = extractMetaMap(html);

  if (options.metaOverrides) {
    for (const [k, v] of Object.entries(options.metaOverrides)) {
      if (v === null) metaMap.delete(k);
      else metaMap.set(k, v);
    }
  }

  const fetchCalls = [];
  const fetchSpy = async (url, init) => {
    fetchCalls.push({ url: String(url), method: (init && init.method) || 'GET' });
    throw new Error(`UNEXPECTED_NETWORK_CALL: ${url}`);
  };

  const storageMap = new Map();
  if (options.localStorageSeed) {
    for (const [k, v] of Object.entries(options.localStorageSeed)) {
      storageMap.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }

  const localStorageMock = {
    get length() {
      return storageMap.size;
    },
    key(i) {
      return Array.from(storageMap.keys())[i] || null;
    },
    getItem(k) {
      return storageMap.has(k) ? storageMap.get(k) : null;
    },
    setItem(k, v) {
      storageMap.set(String(k), String(v));
    },
    removeItem(k) {
      storageMap.delete(String(k));
    },
    clear() {
      storageMap.clear();
    },
  };

  const rootEl = { innerHTML: '', scrollTop: 0 };
  const listeners = {};

  const documentMock = {
    querySelector(sel) {
      const m = String(sel).match(/^meta\[name=["']([^"']+)["']\]$/i);
      if (m) {
        if (!metaMap.has(m[1])) return null;
        return { content: metaMap.get(m[1]) };
      }
      return null;
    },
    getElementById(id) {
      if (id === 'root') return rootEl;
      return null;
    },
    addEventListener() {},
    createElement() {
      return { style: {}, innerHTML: '', appendChild() {}, setAttribute() {} };
    },
  };

  const windowObj = {
    location: {
      hostname: options.hostname || 'preview-staging.vercel.app',
      pathname: '/' + path.basename(relHtmlPath),
      search: '',
      hash: '',
      origin: `https://${options.hostname || 'preview-staging.vercel.app'}`,
    },
    history: { replaceState() {} },
    addEventListener(ev, fn) {
      listeners[ev] = listeners[ev] || [];
      listeners[ev].push(fn);
    },
    fetch: fetchSpy,
    localStorage: localStorageMock,
    document: documentMock,
  };

  const moduleObj = { exports: {} };

  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: windowObj,
    document: documentMock,
    localStorage: localStorageMock,
    sessionStorage: localStorageMock,
    fetch: fetchSpy,
    URL,
    URLSearchParams,
    Buffer,
    TextEncoder,
    TextDecoder,
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    console: { log() {}, warn() {}, error() {}, info() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    alert: () => {},
    confirm: () => false,
    module: moduleObj,
    exports: moduleObj.exports,
    process: { env: options.processEnv || {} },
  };

  const ctx = vm.createContext(sandbox);

  // Step 1: Execute runtime-config.js if requested (mirroring <script src="/runtime-config.js">)
  if (options.runtimeConfigRel) {
    const rcCode = fs.readFileSync(path.join(ROOT, options.runtimeConfigRel), 'utf8');
    vm.runInContext(rcCode, ctx, { filename: options.runtimeConfigRel });
  } else if (options.windowEnv !== undefined) {
    windowObj.__CLASPTEK_ENV__ = options.windowEnv;
  }

  if (options.windowRuntimeConfig !== undefined) {
    windowObj.__CLASPTEK_RUNTIME_CONFIG__ = options.windowRuntimeConfig;
  }

  // Step 2: Execute inline script from the actual HTML file (IIFE exports via module.exports & window)
  vm.runInContext(inlineJs, ctx, { filename: relHtmlPath });

  const exported = moduleObj.exports || {};
  const triggerBoot = async () => {
    if (typeof exported.loadAll === 'function') {
      await exported.loadAll();
      return;
    }
    const domReadyHandlers = listeners['DOMContentLoaded'] || [];
    for (const fn of domReadyHandlers) {
      await fn();
    }
    // Flush microtask queue for async loadAll() triggered inside DOMContentLoaded
    await new Promise((r) => setTimeout(r, 25));
  };

  const helpers = {
    resolveSupabaseConfiguration: exported.resolveSupabaseConfiguration,
    resolveSupabaseProductionConfig: exported.resolveSupabaseProductionConfig,
    validateSupabaseConfiguration: exported.validateSupabaseConfiguration,
    probeAuthenticatedPostgrest: exported.probeAuthenticatedPostgrest,
    probeSupabaseConnectivity: exported.probeSupabaseConnectivity,
    runSupabaseHealthCheck: exported.runSupabaseHealthCheck,
    diagnosePhase15SchemaForensics: exported.diagnosePhase15SchemaForensics,
    upsertProductionBatchLive: exported.upsertProductionBatchLive,
    loadAll: triggerBoot,
    render: exported.render || windowObj.render,
    supabaseClient: exported.supabaseClient || windowObj.supabaseClient,
    state: exported.state || windowObj.state,
    CANONICAL_SUPABASE_REST_ENDPOINT: exported.CANONICAL_SUPABASE_REST_ENDPOINT,
    CANONICAL_SUPABASE_BASE_URL: exported.CANONICAL_SUPABASE_BASE_URL,
  };

  return {
    html,
    app: moduleObj.exports,
    helpers,
    window: windowObj,
    rootEl,
    fetchCalls,
  };
}

const results = [];
async function runTest(id, name, fn) {
  try {
    await fn();
    results.push({ id, name, passed: true });
    console.log(`  [PASS] ${id}: ${name}`);
  } catch (err) {
    results.push({ id, name, passed: false, error: err && err.message ? err.message : String(err) });
    console.error(`  [FAIL] ${id}: ${name}\n         ${err && err.stack ? err.stack : err}`);
  }
}

(async () => {
  console.log('=== Phase 2B.6.95 (AUTH-46F) Legacy Static HTML Production Fallback Remediation Suite ===');
  console.log('(OFFLINE/MOCKED ONLY — executes real HTML inline JS in vm; zero live network/DB calls)\n');

  // Tests 1–4: All four legacy HTML files fail closed when loaded with their tracked runtime-config.js stub
  const stubTestMeta = [
    { id: 'T01-PUBLIC-INDEX-FAIL-CLOSED-ON-STUB', file: HTML_FILES[0] },
    { id: 'T02-ROOT-INDEX-FAIL-CLOSED-ON-STUB', file: HTML_FILES[1] },
    { id: 'T03-CLASPTEK-INVOICE-HTML-FAIL-CLOSED-ON-STUB', file: HTML_FILES[2] },
    { id: 'T04-PUBLIC-CLASPTEK-INVOICE-HTML-FAIL-CLOSED-ON-STUB', file: HTML_FILES[3] },
  ];

  for (const item of stubTestMeta) {
    await runTest(
      item.id,
      `${item.file.rel} + ${item.file.runtimeConfigRel} fails closed with 0 fetch calls and renders unavailable UI`,
      async () => {
        const h = loadLegacyHtmlHarness(item.file.rel, {
          runtimeConfigRel: item.file.runtimeConfigRel,
          hostname: 'staging-preview.vercel.app',
        });

        assert.strictEqual(h.helpers.CANONICAL_SUPABASE_REST_ENDPOINT, '');
        assert.strictEqual(h.helpers.CANONICAL_SUPABASE_BASE_URL, '');

        const cfg = h.helpers.resolveSupabaseConfiguration();
        assert.strictEqual(cfg.isValid, false);
        assert.strictEqual(cfg.isConfigured, false);
        assert.strictEqual(cfg.disabled, true);
        assert.strictEqual(cfg.guardErrorCode, 'SUPABASE_LEGACY_DISABLED');
        assert.strictEqual(cfg.endpoint, '');
        assert.strictEqual(cfg.supabaseUrl, '');
        assert.strictEqual(cfg.projectRef, 'unconfigured');
        assert(!cfg.endpoint.includes(PROD_REF));

        assert.strictEqual(h.helpers.supabaseClient.isConfigured(), false);
        assert.strictEqual(h.helpers.supabaseClient.getEndpoint(), '');
        assert.strictEqual(h.helpers.supabaseClient.getBaseUrl(), '');
        assert.strictEqual(h.helpers.supabaseClient.getAnonKey(), '');

        await h.helpers.loadAll();
        assert.strictEqual(h.helpers.state.auth.isAuthenticated, false);
        assert.strictEqual(h.fetchCalls.length, 0, 'Must perform zero fetch calls when disabled');
        assert(h.rootEl.innerHTML.includes('data-fail-closed="true"'), 'Must render fail-closed unavailable screen');
        assert(h.rootEl.innerHTML.includes('Service Unavailable'), 'Must display clear unavailable state');
        assert(!h.rootEl.innerHTML.includes('formSignIn'), 'Must not leave login form operational when disabled');
        assert(!h.rootEl.innerHTML.includes(PROD_REF), 'Unavailable UI must not leak production project ref');
      }
    );
  }

  // Test 5: Missing runtime configuration (no __CLASPTEK_ENV__) + stale localStorage prod endpoint + cached authSession fails closed
  await runTest(
    'T05-MISSING-RUNTIME-CONFIG-FAILS-CLOSED',
    'Missing runtime-config.js and stale localStorage prod/session entries fail closed with 0 fetch calls and 0 demo auth bypass',
    async () => {
      const h = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: undefined,
        localStorageSeed: {
          'clasptek:supabase_config': {
            endpoint: `${PROD_URL}/rest/v1/`,
            anonKey: MOCK_PUBLIC_KEY,
            status: 'connected',
          },
          'clasptek:auth_session': {
            user: { id: 'u-cached', name: 'Cached Admin', role: 'Super Admin', status: 'active' },
            token: 'sess_cached_local',
            expiresAt: Date.now() + 3600000,
          },
        },
      });

      const cfg = h.helpers.resolveSupabaseConfiguration();
      assert.strictEqual(cfg.isValid, false);
      assert.strictEqual(cfg.isConfigured, false);
      assert.strictEqual(cfg.guardErrorCode, 'SUPABASE_CONFIG_ERROR');
      assert.strictEqual(cfg.endpoint, '');
      assert.strictEqual(cfg.projectRef, 'unconfigured');

      await h.helpers.loadAll();
      assert.strictEqual(h.helpers.state.auth.isAuthenticated, false, 'Must not authenticate via stale localStorage demo session');
      assert.strictEqual(h.helpers.state.supabase.endpoint, '', 'Must not adopt stale localStorage prod endpoint');
      assert.strictEqual(h.fetchCalls.length, 0);
      assert(h.rootEl.innerHTML.includes('data-fail-closed="true"'));
    }
  );

  // Test 6: Empty runtime configuration fails closed even without disable flag
  await runTest(
    'T06-EMPTY-RUNTIME-CONFIG-FAILS-CLOSED',
    'Empty window.__CLASPTEK_ENV__ values fail closed without falling back to production',
    async () => {
      const h = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: { SUPABASE_URL: '   ', SUPABASE_PUBLISHABLE_KEY: '' },
      });
      const cfg = h.helpers.resolveSupabaseConfiguration();
      assert.strictEqual(cfg.isValid, false);
      assert.strictEqual(cfg.isConfigured, false);
      assert.strictEqual(cfg.guardErrorCode, 'SUPABASE_CONFIG_ERROR');
      assert.strictEqual(cfg.endpoint, '');
      assert.strictEqual(h.helpers.supabaseClient.isConfigured(), false);
      assert.strictEqual(h.fetchCalls.length, 0);
    }
  );

  // Test 7: Conflicting configuration (aliases, cross-source, env markers) fails closed
  await runTest(
    'T07-CONFLICTING-CONFIG-FAILS-CLOSED',
    'Conflicting URL aliases, key aliases, cross-source URLs, and env markers all fail closed with SUPABASE_CONFIG_CONFLICT',
    () => {
      // 7a: Divergent URL aliases in __CLASPTEK_ENV__
      const h1 = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: STAGING_URL,
          NEXT_PUBLIC_SUPABASE_URL: PROD_URL,
          SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY,
        },
      });
      assert.strictEqual(h1.helpers.resolveSupabaseConfiguration().guardErrorCode, 'SUPABASE_CONFIG_CONFLICT');
      assert.strictEqual(h1.helpers.supabaseClient.isConfigured(), false);

      // 7b: Divergent key aliases in __CLASPTEK_ENV__
      const h2 = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: STAGING_URL,
          SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY,
          NEXT_PUBLIC_SUPABASE_ANON_KEY: MOCK_PUBLIC_KEY_ALT,
        },
      });
      assert.strictEqual(h2.helpers.resolveSupabaseConfiguration().guardErrorCode, 'SUPABASE_CONFIG_CONFLICT');

      // 7c: Cross-source conflict (__CLASPTEK_ENV__ vs <meta>)
      const h3 = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: STAGING_URL,
          SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY,
        },
        metaOverrides: {
          'supabase-endpoint': PROD_URL,
        },
      });
      assert.strictEqual(h3.helpers.resolveSupabaseConfiguration().guardErrorCode, 'SUPABASE_CONFIG_CONFLICT');

      // 7d: Conflicting deployment markers (production + preview simultaneously)
      const h4 = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: {
          VERCEL_ENV: 'production',
          NEXT_PUBLIC_VERCEL_ENV: 'preview',
          SUPABASE_URL: PROD_URL,
          SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY,
        },
      });
      assert.strictEqual(h4.helpers.resolveSupabaseConfiguration().guardErrorCode, 'SUPABASE_CONFIG_CONFLICT');
    }
  );

  // Test 8: Preview/staging cannot select production; hostname spoofing rejected; valid staging accepted
  await runTest(
    'T08-PREVIEW-STAGING-ISOLATION',
    'Preview/staging rejects production (even with app.clasptek.org hostname spoof) and accepts designated staging project',
    () => {
      // 8a: Preview + Production -> SUPABASE_QUARANTINE_VIOLATION
      const hPreviewProd = loadLegacyHtmlHarness('public/index.html', {
        hostname: 'app.clasptek.org',
        windowEnv: {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: PROD_URL,
          SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY,
        },
      });
      const c1 = hPreviewProd.helpers.resolveSupabaseConfiguration();
      assert.strictEqual(c1.isValid, false);
      assert.strictEqual(c1.guardErrorCode, 'SUPABASE_QUARANTINE_VIOLATION');
      assert.strictEqual(hPreviewProd.helpers.supabaseClient.isConfigured(), false);

      // 8b: Missing environment marker + Production + app.clasptek.org hostname -> SUPABASE_QUARANTINE_VIOLATION
      const hUnverifiedProd = loadLegacyHtmlHarness('public/index.html', {
        hostname: 'app.clasptek.org',
        windowEnv: {
          SUPABASE_URL: PROD_URL,
          SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY,
        },
      });
      const c2 = hUnverifiedProd.helpers.resolveSupabaseConfiguration();
      assert.strictEqual(c2.isValid, false);
      assert.strictEqual(c2.guardErrorCode, 'SUPABASE_QUARANTINE_VIOLATION');

      // 8c: Unauthorized foreign project -> SUPABASE_CONFIG_ERROR
      const hForeign = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: UNKNOWN_URL,
          SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY,
        },
      });
      assert.strictEqual(hForeign.helpers.resolveSupabaseConfiguration().guardErrorCode, 'SUPABASE_CONFIG_ERROR');

      // 8d: Preview + Staging -> ACCEPTED
      const hPreviewStaging = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: STAGING_URL,
          SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY,
        },
      });
      const c4 = hPreviewStaging.helpers.resolveSupabaseConfiguration();
      assert.strictEqual(c4.isValid, true);
      assert.strictEqual(c4.isConfigured, true);
      assert.strictEqual(c4.projectRef, STAGING_REF);
      assert.strictEqual(c4.projectEnvironment, 'staging');
      assert.strictEqual(hPreviewStaging.helpers.supabaseClient.isConfigured(), true);
      assert.strictEqual(hPreviewStaging.helpers.supabaseClient.getBaseUrl(), STAGING_URL);
    }
  );

  // Test 9: Legitimate Production configuration remains possible through validated approved config; Production rejects staging
  await runTest(
    'T09-VALIDATED-PRODUCTION-CONFIG-PRESERVED',
    'Validated Production config (VERCEL_ENV=production + prod ref) is accepted; Production + staging ref fails closed',
    () => {
      const hProd = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: {
          VERCEL_ENV: 'production',
          SUPABASE_URL: PROD_URL,
          SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY,
        },
      });
      const cProd = hProd.helpers.resolveSupabaseConfiguration();
      assert.strictEqual(cProd.isValid, true);
      assert.strictEqual(cProd.isConfigured, true);
      assert.strictEqual(cProd.projectRef, PROD_REF);
      assert.strictEqual(cProd.projectEnvironment, 'production');
      assert.strictEqual(hProd.helpers.supabaseClient.isConfigured(), true);
      assert.strictEqual(hProd.helpers.supabaseClient.getBaseUrl(), PROD_URL);
      assert.strictEqual(hProd.helpers.supabaseClient.getEndpoint(), `${PROD_URL}/rest/v1/`);

      const hProdStaging = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: {
          VERCEL_ENV: 'production',
          SUPABASE_URL: STAGING_URL,
          SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY,
        },
      });
      const cConflict = hProdStaging.helpers.resolveSupabaseConfiguration();
      assert.strictEqual(cConflict.isValid, false);
      assert.strictEqual(cConflict.guardErrorCode, 'SUPABASE_CONFIG_CONFLICT');
    }
  );

  // Test 10: Browser credential exposure scan & secret key rejection
  await runTest(
    'T10-BROWSER-CREDENTIAL-EXPOSURE-AND-SECRET-REJECTION',
    'Zero hardcoded production URLs, publishable keys, service-role keys, or DB URLs in all 4 HTML files and runtime-config stubs',
    () => {
      const forbiddenInTrackedFiles = [
        new RegExp(`https://${PROD_REF}\\.supabase\\.co`, 'i'),
        /sb_publishable_[A-Za-z0-9_-]{8,}/,
        /sb_secret_[A-Za-z0-9_-]{8,}/,
        /sbp_[A-Za-z0-9_-]{8,}/,
        /SUPABASE_SERVICE_ROLE_KEY/,
        /STAGING_SUPABASE_SERVICE_ROLE_KEY/,
        /STAGING_DATABASE_URL/,
        /postgres(?:ql)?:\/\/[^\s'"]+/i,
      ];

      for (const rel of [...HTML_FILES.map((f) => f.rel), 'public/runtime-config.js', 'runtime-config.js']) {
        const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        for (const re of forbiddenInTrackedFiles) {
          assert(!re.test(content), `Tracked browser asset ${rel} matched forbidden pattern ${re}`);
        }
      }

      // Runtime rejection of service_role JWT and sb_secret_ keys
      const serviceRoleJwt = makeJwtWithPayload({ role: 'service_role', ref: STAGING_REF, exp: Math.floor(Date.now() / 1000) + 3600 });
      const hSrv = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: STAGING_URL,
          SUPABASE_PUBLISHABLE_KEY: serviceRoleJwt,
        },
      });
      assert.strictEqual(hSrv.helpers.resolveSupabaseConfiguration().guardErrorCode, 'SUPABASE_SECRET_KEY_FORBIDDEN');
      assert.strictEqual(hSrv.helpers.supabaseClient.isConfigured(), false);

      const hSec = loadLegacyHtmlHarness('public/index.html', {
        windowEnv: {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: STAGING_URL,
          SUPABASE_PUBLISHABLE_KEY: 'sb_secret_mock_forbidden_value_12345',
        },
      });
      assert.strictEqual(hSec.helpers.resolveSupabaseConfiguration().guardErrorCode, 'SUPABASE_SECRET_KEY_FORBIDDEN');
    }
  );

  // Test 11: No direct REST or probe path can bypass the environment guard
  await runTest(
    'T11-NO-DIRECT-REST-OR-PROBE-BYPASS',
    'Direct REST helpers (probeAuthenticatedPostgrest, probeSupabaseConnectivity, runSupabaseHealthCheck, upsertProductionBatchLive, from/rpc/auth) issue 0 fetch calls when disabled or quarantined',
    async () => {
      for (const opts of [
        { runtimeConfigRel: 'public/runtime-config.js' },
        { windowEnv: { VERCEL_ENV: 'preview', SUPABASE_URL: PROD_URL, SUPABASE_PUBLISHABLE_KEY: MOCK_PUBLIC_KEY } },
      ]) {
        const h = loadLegacyHtmlHarness('public/index.html', opts);

        const p1 = await h.helpers.probeAuthenticatedPostgrest();
        assert.strictEqual(p1.networkReachable, false);
        assert.strictEqual(p1.httpStatus, 0);

        const p2 = await h.helpers.probeSupabaseConnectivity();
        assert.strictEqual(p2.reachable, false);
        assert.strictEqual(p2.httpStatus, 0);

        const p3 = await h.helpers.runSupabaseHealthCheck();
        assert.strictEqual(p3.success, false);
        assert.strictEqual(p3.httpStatus, 0);

        const p4 = await h.helpers.diagnosePhase15SchemaForensics();
        assert.strictEqual(p4.tablesPresent, 0);

        await assert.rejects(
          () => h.helpers.upsertProductionBatchLive('programmes', [{ id: 'p1' }]),
          /disabled|prohibited|not configured|invalid/i
        );

        const qRes = await h.helpers.supabaseClient.from('programmes').select('*');
        assert.strictEqual(qRes.ok, false);

        const rpcRes = await h.helpers.supabaseClient.rpc('get_auth_tenant_id');
        assert.strictEqual(rpcRes.ok, false);

        const authRes = await h.helpers.supabaseClient.auth.signInWithPassword('test@clasptek.org', 'Password123');
        assert.strictEqual(authRes.success, false);

        assert.strictEqual(h.fetchCalls.length, 0, 'Zero network requests permitted on disabled/quarantined config');
      }
    }
  );

  // Test 12: Real DOM load order & disable-flag precedence over <meta> tags
  await runTest(
    'T12-REAL-SCRIPT-LOAD-ORDER-AND-DISABLE-PRECEDENCE',
    'All 4 HTML files load /runtime-config.js before inline <script> with empty <meta> tags, and disable flag overrides even mutated <meta> tags',
    () => {
      for (const item of HTML_FILES) {
        const html = fs.readFileSync(path.join(ROOT, item.rel), 'utf8');
        const rcIdx = html.indexOf('<script src="/runtime-config.js"></script>');
        const inlineIdx = html.indexOf('<script>');
        assert(rcIdx > 0, `${item.rel} must include <script src="/runtime-config.js"></script>`);
        assert(inlineIdx > rcIdx, `${item.rel} must load /runtime-config.js BEFORE inline <script>`);

        const metaMap = extractMetaMap(html);
        assert.strictEqual(metaMap.get('supabase-endpoint'), '', `${item.rel} meta supabase-endpoint must be empty`);
        assert.strictEqual(metaMap.get('supabase-publishable-key'), '', `${item.rel} meta supabase-publishable-key must be empty`);
        assert.strictEqual(metaMap.get('supabase-anon-key'), '', `${item.rel} meta supabase-anon-key must be empty`);

        // Even if <meta> were populated externally, LEGACY_STATIC_SUPABASE_DISABLED=true in runtime-config.js MUST win
        const h = loadLegacyHtmlHarness(item.rel, {
          runtimeConfigRel: item.runtimeConfigRel,
          metaOverrides: {
            'supabase-endpoint': PROD_URL,
            'supabase-publishable-key': MOCK_PUBLIC_KEY,
            'clasptek-env': 'production',
          },
        });
        const cfg = h.helpers.resolveSupabaseConfiguration();
        assert.strictEqual(cfg.isValid, false);
        assert.strictEqual(cfg.disabled, true);
        assert.strictEqual(cfg.guardErrorCode, 'SUPABASE_LEGACY_DISABLED');
      }
    }
  );

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n=== AUTH-46F SUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();
