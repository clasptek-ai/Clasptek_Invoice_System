/**
 * scripts/test_phase2b693_auth46d_supabase_isolation_remediation.js
 *
 * CLASPTEK Phase 2B.6.93 (AUTH-46D) — Legacy Supabase Environment Isolation Remediation Suite
 *
 * CLASSIFICATION: STRICTLY OFFLINE / MOCKED UNIT & STATIC REGRESSION SUITE.
 * - Zero outbound network calls, zero live Supabase connections, zero SQL execution.
 * - Does NOT prove live Vercel Dashboard or live Supabase runtime behavior.
 * - Covers all 13 required AUTH-46D verification scenarios.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const https = require('https');
const ts = require('typescript');

process.env.NODE_ENV = 'test';
process.env.CLASPTEK_TEST_MODE = 'true';

const ROOT = path.resolve(__dirname, '..');
const STAGING_REF = 'dwhjoiebzwnjdpcvcwvs';
const PROD_REF = 'logaawoigfxnisimfatf';
const STAGING_URL = `https://${STAGING_REF}.supabase.co`;
const PROD_URL = `https://${PROD_REF}.supabase.co`;
const UNKNOWN_URL = 'https://unauthorizedproject999.supabase.co';
const MOCK_ANON_KEY = 'mock_anon_key_auth46d_non_secret';
const MOCK_SERVICE_KEY = 'mock_service_key_auth46d_non_secret';

const ALL_ENV_KEYS = [
  'VERCEL_ENV',
  'CLASPTEK_ENV',
  'NEXT_PUBLIC_VERCEL_ENV',
  'NEXT_PUBLIC_CLASPTEK_ENV',
  'SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_SUPABASE_ANON_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_SECRET_KEY',
  'STAGING_SUPABASE_URL',
  'STAGING_SUPABASE_ANON_KEY',
  'STAGING_SUPABASE_SERVICE_ROLE_KEY',
  'STAGING_DATABASE_URL',
  'CLASPTEK_INTAKE_WEBHOOK_SECRET',
  'CLASPTEK_WEBHOOK_SECRET',
  'CLASPTEK_TEST_MODE',
];

function withEnv(overrides, fn) {
  const backup = {};
  for (const k of ALL_ENV_KEYS) {
    backup[k] = process.env[k];
    delete process.env[k];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const k of ALL_ENV_KEYS) {
      if (backup[k] === undefined) delete process.env[k];
      else process.env[k] = backup[k];
    }
  }
}

async function withEnvAsync(overrides, fn) {
  const backup = {};
  for (const k of ALL_ENV_KEYS) {
    backup[k] = process.env[k];
    delete process.env[k];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of ALL_ENV_KEYS) {
      if (backup[k] === undefined) delete process.env[k];
      else process.env[k] = backup[k];
    }
  }
}

function loadTsModule(relPath, extraMocks = {}) {
  const fullPath = path.isAbsolute(relPath) ? relPath : path.join(ROOT, relPath);
  const code = fs.readFileSync(fullPath, 'utf8');
  const js = ts.transpileModule(code, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;

  const mod = { exports: {} };
  const customRequire = (id) => {
    if (extraMocks[id]) return extraMocks[id];
    if (id === '@supabase/ssr') {
      return {
        createBrowserClient: (url, key, opts) => ({ __kind: 'browser', url, key, opts }),
        createServerClient: (url, key, opts) => ({
          __kind: 'server',
          url,
          key,
          opts,
          auth: { getUser: async () => ({ data: { user: { id: 'usr_mock' } } }) },
        }),
      };
    }
    if (id === '@supabase/supabase-js') {
      return {
        createClient: (url, key, opts) => ({ __kind: 'service', url, key, opts }),
      };
    }
    if (id === 'next/headers') {
      return {
        cookies: async () => ({
          getAll: () => [],
          set: () => {},
        }),
      };
    }
    if (id === 'next/server') {
      return {
        NextResponse: {
          next: ({ request }) => ({ cookies: { set: () => {} }, request }),
        },
      };
    }
    if (id.startsWith('@/')) {
      const target = path.join(ROOT, id.slice(2));
      const tsPath = target.endsWith('.ts') || target.endsWith('.tsx') ? target : `${target}.ts`;
      return loadTsModule(tsPath, extraMocks);
    }
    return require(id);
  };

  const fn = new Function('require', 'module', 'exports', 'process', '__dirname', 'globalThis', js);
  fn(customRequire, mod, mod.exports, process, path.dirname(fullPath), globalThis);
  return mod.exports;
}

function createMockReqRes({ method = 'POST', url = '/api/admin/provision-user', headers = {}, body = {} }) {
  const listeners = {};
  const req = {
    method,
    url,
    headers,
    on(evt, cb) {
      listeners[evt] = cb;
      if (evt === 'end') {
        const raw = JSON.stringify(body);
        if (listeners.data) listeners.data(Buffer.from(raw));
        cb();
      }
    },
  };
  const resHeaders = {};
  let endedBody = '';
  const res = {
    statusCode: 200,
    setHeader(k, v) {
      resHeaders[k.toLowerCase()] = v;
    },
    end(chunk = '') {
      endedBody += chunk;
      return res;
    },
    getJson() {
      return endedBody ? JSON.parse(endedBody) : null;
    },
    getRaw() {
      return endedBody;
    },
  };
  return { req, res };
}

const projectGuard = loadTsModule('lib/supabase/project-guard.ts');
const browserClientMod = loadTsModule('lib/supabase/client.ts');
const serverClientMod = loadTsModule('lib/supabase/server.ts');
const middlewareMod = loadTsModule('lib/supabase/middleware.ts');
const adminHandler = require('../api/admin.js');

const results = [];
async function test(id, name, fn) {
  try {
    await fn();
    results.push({ id, name, passed: true });
    console.log(`  [PASS] ${id}: ${name}`);
  } catch (err) {
    results.push({ id, name, passed: false, error: err.message });
    console.error(`  [FAIL] ${id}: ${name}\n         ${err.message}`);
  }
}

(async () => {
  console.log('=== Phase 2B.6.93 (AUTH-46D) Legacy Supabase Environment Isolation Remediation Suite ===');
  console.log('(OFFLINE/MOCKED ONLY — zero database/network calls; does NOT prove live Supabase isolation)\n');

  // Scenario 1: Preview + staging project -> accepted
  await test('T01-PREVIEW-STAGING-ACCEPTED', 'Preview + staging project accepted across guard, browser, server, middleware, and api/admin.js', async () => {
    await withEnvAsync(
      {
        VERCEL_ENV: 'preview',
        NEXT_PUBLIC_VERCEL_ENV: 'preview',
        SUPABASE_URL: STAGING_URL,
        NEXT_PUBLIC_SUPABASE_URL: STAGING_URL,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: MOCK_ANON_KEY,
        SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
      },
      async () => {
        assert.strictEqual(projectGuard.validateSupabaseProjectRef(STAGING_URL), STAGING_URL);
        assert.strictEqual(projectGuard.validateSupabaseBrowserProjectRef(STAGING_URL), STAGING_URL);
        const bc = browserClientMod.createSupabaseBrowserClient();
        assert.strictEqual(bc.url, STAGING_URL);
        const sc = await serverClientMod.createSupabaseServerClient();
        assert.strictEqual(sc.url, STAGING_URL);
        const svc = serverClientMod.createSupabaseServiceClient();
        assert.strictEqual(svc.url, STAGING_URL);
        const mw = await middlewareMod.updateSupabaseSession({ cookies: { getAll: () => [], set: () => {} } });
        assert.strictEqual(mw.user.id, 'usr_mock');
        const adminCreds = adminHandler.resolveCredentials();
        assert.strictEqual(adminCreds.supabaseUrl, STAGING_URL);
        assert.strictEqual(adminCreds.secretKey, MOCK_SERVICE_KEY);
      }
    );
  });

  // Scenario 2: Preview + production project -> rejected
  await test('T02-PREVIEW-PROD-REJECTED', 'Preview + production project rejected (SUPABASE_QUARANTINE_VIOLATION) across all entry points', async () => {
    await withEnvAsync(
      {
        VERCEL_ENV: 'preview',
        NEXT_PUBLIC_VERCEL_ENV: 'preview',
        SUPABASE_URL: PROD_URL,
        NEXT_PUBLIC_SUPABASE_URL: PROD_URL,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: MOCK_ANON_KEY,
        SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
      },
      async () => {
        assert.throws(() => projectGuard.validateSupabaseProjectRef(PROD_URL), /SUPABASE_QUARANTINE_VIOLATION/);
        assert.throws(() => projectGuard.validateSupabaseBrowserProjectRef(PROD_URL), /SUPABASE_QUARANTINE_VIOLATION/);
        assert.throws(() => browserClientMod.createSupabaseBrowserClient(), /SUPABASE_QUARANTINE_VIOLATION/);
        await assert.rejects(() => serverClientMod.createSupabaseServerClient(), /SUPABASE_QUARANTINE_VIOLATION/);
        assert.throws(() => serverClientMod.createSupabaseServiceClient(), /SUPABASE_QUARANTINE_VIOLATION/);
        await assert.rejects(
          () => middlewareMod.updateSupabaseSession({ cookies: { getAll: () => [], set: () => {} } }),
          /SUPABASE_QUARANTINE_VIOLATION/
        );
        assert.throws(() => adminHandler.resolveCredentials(), /SUPABASE_QUARANTINE_VIOLATION/);
      }
    );
  });

  // Scenario 3: Production + production project -> accepted
  await test('T03-PROD-PROD-ACCEPTED', 'Production + production project accepted across guard, browser, server, middleware, and api/admin.js', async () => {
    await withEnvAsync(
      {
        VERCEL_ENV: 'production',
        NEXT_PUBLIC_VERCEL_ENV: 'production',
        SUPABASE_URL: PROD_URL,
        NEXT_PUBLIC_SUPABASE_URL: PROD_URL,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: MOCK_ANON_KEY,
        SUPABASE_SECRET_KEY: MOCK_SERVICE_KEY,
      },
      async () => {
        assert.strictEqual(projectGuard.validateSupabaseProjectRef(PROD_URL), PROD_URL);
        assert.strictEqual(projectGuard.validateSupabaseBrowserProjectRef(PROD_URL), PROD_URL);
        const bc = browserClientMod.createSupabaseBrowserClient();
        assert.strictEqual(bc.url, PROD_URL);
        const sc = await serverClientMod.createSupabaseServerClient();
        assert.strictEqual(sc.url, PROD_URL);
        const svc = serverClientMod.createSupabaseServiceClient();
        assert.strictEqual(svc.url, PROD_URL);
        const adminCreds = adminHandler.resolveCredentials();
        assert.strictEqual(adminCreds.supabaseUrl, PROD_URL);
      }
    );
  });

  // Scenario 4: Production + staging project -> rejected
  await test('T04-PROD-STAGING-REJECTED', 'Production + staging project rejected (SUPABASE_CONFIG_CONFLICT) across all entry points', async () => {
    await withEnvAsync(
      {
        VERCEL_ENV: 'production',
        NEXT_PUBLIC_VERCEL_ENV: 'production',
        SUPABASE_URL: STAGING_URL,
        NEXT_PUBLIC_SUPABASE_URL: STAGING_URL,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: MOCK_ANON_KEY,
        SUPABASE_SECRET_KEY: MOCK_SERVICE_KEY,
      },
      async () => {
        assert.throws(() => projectGuard.validateSupabaseProjectRef(STAGING_URL), /SUPABASE_CONFIG_CONFLICT/);
        assert.throws(() => projectGuard.validateSupabaseBrowserProjectRef(STAGING_URL), /SUPABASE_CONFIG_CONFLICT/);
        assert.throws(() => browserClientMod.createSupabaseBrowserClient(), /SUPABASE_CONFIG_CONFLICT/);
        await assert.rejects(() => serverClientMod.createSupabaseServerClient(), /SUPABASE_CONFIG_CONFLICT/);
        assert.throws(() => serverClientMod.createSupabaseServiceClient(), /SUPABASE_CONFIG_CONFLICT/);
        assert.throws(() => adminHandler.resolveCredentials(), /SUPABASE_CONFIG_CONFLICT/);
      }
    );
  });

  // Scenario 5: Missing project URL -> rejected
  await test('T05-MISSING-URL-REJECTED', 'Missing project URL fails closed across all entry points (no silent production fallback)', async () => {
    await withEnvAsync(
      {
        VERCEL_ENV: 'preview',
        NEXT_PUBLIC_VERCEL_ENV: 'preview',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: MOCK_ANON_KEY,
        SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
      },
      async () => {
        assert.throws(() => projectGuard.validateSupabaseProjectRef(''), /SUPABASE_CONFIG_ERROR/);
        assert.throws(() => browserClientMod.createSupabaseBrowserClient(), /not configured/);
        await assert.rejects(() => serverClientMod.createSupabaseServerClient(), /SUPABASE_CONFIG_ERROR/);
        assert.throws(() => serverClientMod.createSupabaseServiceClient(), /SUPABASE_CONFIG_ERROR/);
        const mw = await middlewareMod.updateSupabaseSession({ cookies: { getAll: () => [], set: () => {} } });
        assert.strictEqual(mw.user, null);
        assert.throws(() => adminHandler.resolveCredentials(), /SUPABASE_CONFIG_ERROR/);
      }
    );
  });

  // Scenario 6: Conflicting URL aliases -> rejected
  await test('T06-CONFLICTING-ALIASES-REJECTED', 'Conflicting SUPABASE_URL vs NEXT_PUBLIC_SUPABASE_URL and divergent service keys fail closed', async () => {
    await withEnvAsync(
      {
        VERCEL_ENV: 'preview',
        SUPABASE_URL: STAGING_URL,
        NEXT_PUBLIC_SUPABASE_URL: PROD_URL,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: MOCK_ANON_KEY,
        SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
      },
      async () => {
        await assert.rejects(() => serverClientMod.createSupabaseServerClient(), /SUPABASE_CONFIG_CONFLICT/);
        assert.throws(() => serverClientMod.createSupabaseServiceClient(), /SUPABASE_CONFIG_CONFLICT/);
        assert.throws(() => adminHandler.resolveCredentials(), /SUPABASE_CONFIG_CONFLICT/);
      }
    );

    withEnv(
      {
        VERCEL_ENV: 'preview',
        SUPABASE_URL: STAGING_URL,
        SUPABASE_SERVICE_ROLE_KEY: 'key_a_mock',
        SUPABASE_SECRET_KEY: 'key_b_mock',
      },
      () => {
        assert.throws(() => serverClientMod.createSupabaseServiceClient(), /SUPABASE_CONFIG_CONFLICT/);
        assert.throws(() => adminHandler.resolveCredentials(), /SUPABASE_CONFIG_CONFLICT/);
      }
    );
  });

  // Scenario 7: api/admin.js rejects invalid project configuration BEFORE privileged operations (0 outbound HTTPS calls)
  await test('T07-ADMIN-REJECTS-INVALID-CONFIG-BEFORE-OPS', 'api/admin.js rejects quarantined/conflicting/missing config across all 3 actions with 0 outbound HTTPS calls', async () => {
    const origHttpsRequest = https.request;
    let outboundCalls = 0;
    https.request = () => {
      outboundCalls++;
      throw new Error('UNEXPECTED_OUTBOUND_HTTPS_CALL');
    };

    try {
      const actions = [
        '/api/admin/provision-user',
        '/api/admin/delete-personnel',
        '/api/admin?action=google-forms-intake',
      ];

      // Case A: Preview + Production URL -> 500 SUPABASE_QUARANTINE_VIOLATION
      await withEnvAsync(
        {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: PROD_URL,
          SUPABASE_SECRET_KEY: MOCK_SERVICE_KEY,
        },
        async () => {
          for (const url of actions) {
            const { req, res } = createMockReqRes({
              url,
              headers: { authorization: 'Bearer aaa.bbb.ccc' },
              body: { email: 'test@clasptek.org' },
            });
            await adminHandler(req, res);
            assert.strictEqual(res.statusCode, 500, `Expected 500 for ${url}, got ${res.statusCode}`);
            const payload = res.getJson();
            assert.strictEqual(payload.error, 'SUPABASE_QUARANTINE_VIOLATION');
            assert(!res.getRaw().includes(MOCK_SERVICE_KEY), 'Must never leak secret key in error response');
          }
        }
      );

      // Case B: Conflicting URL aliases -> 500 SUPABASE_CONFIG_CONFLICT
      await withEnvAsync(
        {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: STAGING_URL,
          NEXT_PUBLIC_SUPABASE_URL: PROD_URL,
          SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
        },
        async () => {
          const { req, res } = createMockReqRes({
            url: '/api/admin/provision-user',
            headers: { authorization: 'Bearer aaa.bbb.ccc' },
          });
          await adminHandler(req, res);
          assert.strictEqual(res.statusCode, 500);
          assert.strictEqual(res.getJson().error, 'SUPABASE_CONFIG_CONFLICT');
        }
      );

      // Case C: Missing URL -> 500 SUPABASE_CONFIG_ERROR
      await withEnvAsync(
        {
          VERCEL_ENV: 'preview',
          SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
        },
        async () => {
          const { req, res } = createMockReqRes({
            url: '/api/admin/delete-personnel',
            headers: { authorization: 'Bearer aaa.bbb.ccc' },
          });
          await adminHandler(req, res);
          assert.strictEqual(res.statusCode, 500);
          assert.strictEqual(res.getJson().error, 'SUPABASE_CONFIG_ERROR');
        }
      );

      assert.strictEqual(outboundCalls, 0, 'Zero outbound HTTPS calls must occur when project guard rejects');
    } finally {
      https.request = origHttpsRequest;
    }
  });

  // Scenario 8: api/admin.js still enforces existing auth (401) and RBAC (403) under valid staging config
  await test('T08-ADMIN-PRESERVES-AUTH-AND-RBAC', 'api/admin.js enforces 401 unauthenticated and 403 non-admin RBAC when Preview+Staging config is valid', async () => {
    const origHttpsRequest = https.request;
    let lastHostname = null;

    https.request = (opts, cb) => {
      lastHostname = opts.hostname;
      const reqListeners = {};
      const fakeReq = {
        on(evt, fn) {
          reqListeners[evt] = fn;
        },
        write() {},
        end() {
          const resListeners = {};
          let statusCode = 200;
          let responseData = {};
          if (opts.path.startsWith('/auth/v1/user')) {
            responseData = { id: '11111111-1111-4111-8111-111111111111', email: 'staff@clasptek.org' };
          } else if (opts.path.startsWith('/rest/v1/tenant_memberships')) {
            responseData = [{ role: 'STAFF', tenant_id: '22222222-2222-4222-8222-222222222222', status: 'active' }];
          }
          const fakeRes = {
            statusCode,
            on(evt, fn) {
              resListeners[evt] = fn;
              if (evt === 'end') {
                if (resListeners.data) resListeners.data(JSON.stringify(responseData));
                fn();
              }
            },
          };
          cb(fakeRes);
        },
      };
      return fakeReq;
    };

    try {
      await withEnvAsync(
        {
          VERCEL_ENV: 'preview',
          SUPABASE_URL: STAGING_URL,
          SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
          CLASPTEK_INTAKE_WEBHOOK_SECRET: 'mock_webhook_secret_auth46d',
        },
        async () => {
          // 8a. Missing Bearer token -> 401
          const r1 = createMockReqRes({ url: '/api/admin/provision-user', headers: {} });
          await adminHandler(r1.req, r1.res);
          assert.strictEqual(r1.res.statusCode, 401);

          // 8b. Non-SUPER_ADMIN (STAFF) on provision-user -> 403 (after validating against staging host only)
          const r2 = createMockReqRes({
            url: '/api/admin/provision-user',
            headers: { authorization: 'Bearer hdr.pay.sig' },
            body: { email: 'new@clasptek.org' },
          });
          await adminHandler(r2.req, r2.res);
          assert.strictEqual(r2.res.statusCode, 403);
          assert.strictEqual(lastHostname, `${STAGING_REF}.supabase.co`);

          // 8c. Non-SUPER_ADMIN/FINANCE_MANAGER (STAFF) on delete-personnel -> 403
          const r3 = createMockReqRes({
            url: '/api/admin/delete-personnel',
            headers: { authorization: 'Bearer hdr.pay.sig' },
            body: { personnelId: '33333333-3333-4333-8333-333333333333' },
          });
          await adminHandler(r3.req, r3.res);
          assert.strictEqual(r3.res.statusCode, 403);

          // 8d. Invalid webhook secret & no JWT on google-forms-intake -> 401
          const r4 = createMockReqRes({
            url: '/api/admin?action=google-forms-intake',
            headers: { 'x-clasptek-webhook-secret': 'wrong_secret' },
          });
          await adminHandler(r4.req, r4.res);
          assert.strictEqual(r4.res.statusCode, 401);
        }
      );
    } finally {
      https.request = origHttpsRequest;
    }
  });

  // Scenario 9: Health diagnostics identify staging correctly
  await test('T09-HEALTH-IDENTIFIES-STAGING', 'lib/supabase/health.ts identifies staging ref & name accurately in Preview (never production)', async () => {
    const mockBrowserClient = {
      auth: { getSession: async () => ({ data: { session: { user: { id: 'u1' } } }, error: null }) },
      rpc: async () => ({ data: 'tenant-1', error: null }),
      from: () => ({ select: () => ({ limit: async () => ({ error: null, status: 200 }) }) }),
    };
    const healthMod = loadTsModule('lib/supabase/health.ts', {
      '@/lib/supabase/client': { getSupabaseBrowserClient: () => mockBrowserClient },
    });

    await withEnvAsync(
      {
        NEXT_PUBLIC_VERCEL_ENV: 'preview',
        NEXT_PUBLIC_SUPABASE_URL: STAGING_URL,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: MOCK_ANON_KEY,
      },
      async () => {
        const cfg = healthMod.resolveActiveHealthProjectConfig();
        assert.strictEqual(cfg.configValid, true);
        assert.strictEqual(cfg.projectRef, STAGING_REF);
        assert.strictEqual(cfg.projectName, 'Clasptek Staging');

        const diag = await healthMod.runDatabaseHealthProbe();
        assert.strictEqual(diag.status, 'POSTGRESQL_ACTIVE');
        assert.strictEqual(diag.projectRef, STAGING_REF);
        assert.strictEqual(diag.projectName, 'Clasptek Staging');
        assert.strictEqual(diag.configValid, true);
        assert.notStrictEqual(diag.projectRef, PROD_REF);
      }
    );
  });

  // Scenario 10: Health diagnostics identify production correctly
  await test('T10-HEALTH-IDENTIFIES-PRODUCTION', 'lib/supabase/health.ts identifies production ref & name accurately in Production', async () => {
    const mockBrowserClient = {
      auth: { getSession: async () => ({ data: { session: { user: { id: 'u1' } } }, error: null }) },
      rpc: async () => ({ data: 'tenant-1', error: null }),
      from: () => ({ select: () => ({ limit: async () => ({ error: null, status: 200 }) }) }),
    };
    const healthMod = loadTsModule('lib/supabase/health.ts', {
      '@/lib/supabase/client': { getSupabaseBrowserClient: () => mockBrowserClient },
    });

    await withEnvAsync(
      {
        NEXT_PUBLIC_VERCEL_ENV: 'production',
        NEXT_PUBLIC_SUPABASE_URL: PROD_URL,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: MOCK_ANON_KEY,
      },
      async () => {
        const cfg = healthMod.resolveActiveHealthProjectConfig();
        assert.strictEqual(cfg.configValid, true);
        assert.strictEqual(cfg.projectRef, PROD_REF);
        assert.strictEqual(cfg.projectName, 'Clasptek Enterprise (Production)');

        const diag = await healthMod.runDatabaseHealthProbe();
        assert.strictEqual(diag.status, 'POSTGRESQL_ACTIVE');
        assert.strictEqual(diag.projectRef, PROD_REF);
        assert.strictEqual(diag.configValid, true);
      }
    );
  });

  // Scenario 11: Unknown / missing / quarantined project identity fails closed
  await test('T11-HEALTH-UNKNOWN-OR-INVALID-FAILS-CLOSED', 'lib/supabase/health.ts fails closed on unknown, missing, or quarantined URLs with 0 client calls', async () => {
    let clientCalls = 0;
    const healthMod = loadTsModule('lib/supabase/health.ts', {
      '@/lib/supabase/client': {
        getSupabaseBrowserClient: () => {
          clientCalls++;
          throw new Error('SHOULD_NOT_BE_CALLED');
        },
      },
    });

    assert.notStrictEqual(healthMod.INITIAL_DIAGNOSTIC_STATE.projectRef, PROD_REF);
    assert.strictEqual(healthMod.INITIAL_DIAGNOSTIC_STATE.projectRef, 'unconfigured');

    // 11a. Missing URL
    await withEnvAsync({ NEXT_PUBLIC_VERCEL_ENV: 'preview' }, async () => {
      const diag = await healthMod.runDatabaseHealthProbe();
      assert.strictEqual(diag.status, 'POSTGRESQL_UNREACHABLE');
      assert.strictEqual(diag.projectRef, 'unconfigured');
      assert.strictEqual(diag.configValid, false);
    });

    // 11b. Unknown unauthorized project ref
    await withEnvAsync(
      { NEXT_PUBLIC_VERCEL_ENV: 'preview', NEXT_PUBLIC_SUPABASE_URL: UNKNOWN_URL },
      async () => {
        const diag = await healthMod.runDatabaseHealthProbe();
        assert.strictEqual(diag.status, 'POSTGRESQL_UNREACHABLE');
        assert.strictEqual(diag.projectRef, 'invalid');
        assert.strictEqual(diag.configValid, false);
        assert.match(diag.errorDetails, /unauthorized project/i);
      }
    );

    // 11c. Preview + Production URL -> quarantined fail closed
    await withEnvAsync(
      { NEXT_PUBLIC_VERCEL_ENV: 'preview', NEXT_PUBLIC_SUPABASE_URL: PROD_URL },
      async () => {
        const diag = await healthMod.runDatabaseHealthProbe();
        assert.strictEqual(diag.status, 'POSTGRESQL_UNREACHABLE');
        assert.strictEqual(diag.projectRef, 'invalid');
        assert.strictEqual(diag.configValid, false);
        assert.match(diag.errorDetails, /SUPABASE_QUARANTINE_VIOLATION/);
      }
    );

    assert.strictEqual(clientCalls, 0, 'Browser client must not be invoked when health config validation fails closed');
  });

  // Scenario 12: Legacy static configuration cannot silently use production in Preview
  await test('T12-LEGACY-STATIC-CONFIG-FAIL-CLOSED', 'public/runtime-config.js and runtime-config.js contain zero prod/staging URLs or keys and fail closed', () => {
    for (const rel of ['public/runtime-config.js', 'runtime-config.js']) {
      const fullPath = path.join(ROOT, rel);
      const raw = fs.readFileSync(fullPath, 'utf8');
      assert(!raw.includes(PROD_REF), `${rel} must not contain production project ref`);
      assert(!raw.includes(STAGING_REF), `${rel} must not hardcode staging project ref`);
      assert(!/supabase\.co/i.test(raw), `${rel} must not hardcode any supabase.co URL`);
      assert(!/sb_publishable_|sb_secret_|eyJ[A-Za-z0-9_-]{10,}\./.test(raw), `${rel} must not embed keys or tokens`);

      const sandbox = { window: {} };
      vm.runInNewContext(raw, sandbox);
      assert(sandbox.window.__CLASPTEK_ENV__, `${rel} must define window.__CLASPTEK_ENV__`);
      assert.strictEqual(sandbox.window.__CLASPTEK_ENV__.SUPABASE_URL, '');
      assert.strictEqual(sandbox.window.__CLASPTEK_ENV__.SUPABASE_PUBLISHABLE_KEY, '');
      assert.strictEqual(sandbox.window.__CLASPTEK_ENV__.CONFIG_STATUS, 'UNCONFIGURED_FAIL_CLOSED');
      assert.strictEqual(sandbox.window.__CLASPTEK_ENV__.LEGACY_STATIC_SUPABASE_DISABLED, true);
      assert.strictEqual(Object.isFrozen(sandbox.window.__CLASPTEK_ENV__), true);
    }
  });

  // Scenario 13: Browser-facing source & static assets do not expose service-role credentials or DB connection strings
  await test('T13-BROWSER-SERVER-CREDENTIAL-ISOLATION', 'Zero client components or static runtime assets import server/service clients or expose privileged secrets', () => {
    const walk = (dir, acc = []) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', '.next', '.git', 'scripts', 'scratch'].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, acc);
        else if (/\.(ts|tsx)$/.test(entry.name)) acc.push(full);
      }
      return acc;
    };

    const tsFiles = walk(ROOT);
    const forbiddenClientPatterns = [
      /lib\/supabase\/server/,
      /\bcreateSupabaseServiceClient\b/,
      /\bSUPABASE_SECRET_KEY\b/,
      /\bSUPABASE_SERVICE_ROLE_KEY\b/,
      /\bSTAGING_SUPABASE_SERVICE_ROLE_KEY\b/,
      /\bSTAGING_DATABASE_URL\b/,
      /postgres(?:ql)?:\/\//i,
    ];

    for (const file of tsFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const isClientComponent = /^\s*['"]use client['"]/.test(src) || file.endsWith(path.join('lib', 'supabase', 'client.ts')) || file.endsWith(path.join('lib', 'supabase', 'health.ts'));
      if (!isClientComponent) continue;
      for (const re of forbiddenClientPatterns) {
        assert(!re.test(src), `Browser-side file ${path.relative(ROOT, file)} matched forbidden pattern ${re}`);
      }
    }

    // Verify next.config.mjs does not expose any privileged env var
    const nextCfg = fs.readFileSync(path.join(ROOT, 'next.config.mjs'), 'utf8');
    assert(!/SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY|STAGING_DATABASE_URL|STAGING_SUPABASE_SERVICE_ROLE_KEY/.test(nextCfg));
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n=== AUTH-46D SUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
})();
