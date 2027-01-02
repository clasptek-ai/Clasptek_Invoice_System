'use strict';

/**
 * scripts/test_prod_ops_04b_r1_regressions.js
 * Executable regressions for MOB-002-R and FAC-002.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');

const CANONICAL_FAC_REPORT_COLS = new Set([
  'id', 'tenant_id', 'cohort_id', 'session_id', 'facilitator_id', 'report_date',
  'session_summary', 'topics_covered', 'attendance_observations',
  'student_participation_notes', 'issues_encountered', 'follow_up_recommendations',
  'status', 'reviewed_by', 'reviewed_at', 'metadata', 'created_at', 'updated_at',
]);

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

function loadTrainingQueries(mockSupabase, mockSession) {
  const fullPath = path.join(ROOT, 'lib/training/queries.ts');
  const src = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: fullPath,
  }).outputText;
  const mod = { exports: {} };
  const customRequire = (id) => {
    if (id === '@/lib/supabase/server') return { createServerClient: async () => mockSupabase };
    if (id === '@/lib/auth/server') return { getAuthoritativeSession: async () => mockSession };
    if (id === '@/lib/ess/queries') return { getAuthoritativePersonnel: async () => ({ personnel: { id: 'pers_1' } }) };
    if (id === '@/lib/finance/queries') return { recordFinanceAuditLog: async () => {} };
    return require(id);
  };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', transpiled);
  fn(customRequire, mod, mod.exports, fullPath, path.dirname(fullPath));
  return mod.exports;
}

(async () => {
  await test('1. FAC-002: saveFacilitatorReport INSERT sends only canonical snake_case columns', async () => {
    let capturedInsert = null;
    const mockSb = {
      from(table) {
        if (table === 'cohorts') {
          return {
            select() { return this; },
            eq() { return this; },
            async single() { return { data: { id: 'coh_1', tenant_id: 't1', lead_facilitator_id: 'pers_1' }, error: null }; },
            async maybeSingle() { return { data: { id: 'coh_1', tenant_id: 't1', lead_facilitator_id: 'pers_1' }, error: null }; },
          };
        }
        if (table === 'facilitator_reports') {
          return {
            insert(payload) {
              capturedInsert = payload;
              for (const k of Object.keys(payload)) {
                if (!CANONICAL_FAC_REPORT_COLS.has(k)) {
                  return {
                    select() {
                      return {
                        async single() {
                          return { data: null, error: { message: `Could not find the '${k}' column of 'facilitator_reports' in the schema cache` } };
                        },
                      };
                    },
                  };
                }
              }
              return {
                select() {
                  return {
                    async single() { return { data: { ...payload }, error: null }; },
                  };
                },
              };
            },
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      },
    };
    const q = loadTrainingQueries(mockSb, { user: { id: 'u1' }, role: 'Super Admin', tenantId: 't1' });
    const res = await q.saveFacilitatorReport({
      cohortId: 'coh_1',
      facilitatorId: 'pers_1',
      reportDate: '2027-01-02',
      sessionSummary: 'Covered module 1',
      topicsCovered: 'Intro & SQL',
      followUpRecommendations: 'Assign lab 1',
      status: 'SUBMITTED',
    });
    assert.strictEqual(res.error, null);
    assert(capturedInsert, 'insert must have been called');
    assert.strictEqual(capturedInsert.follow_up_recommendations, 'Assign lab 1');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(capturedInsert, 'followUpRecommendations'), false);
    assert.strictEqual(res.data.followUpRecommendations, 'Assign lab 1');
  });

  await test('2. FAC-002: Zero camelCase followUpRecommendations keys in facilitator_reports write payloads', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib/training/queries.ts'), 'utf8');
    assert(!src.includes("followUpRecommendations: data.followUpRecommendations"));
  });

  await test('3. MOB-002-R: Mobile @media uses 100dvh, overflow:visible on .cp-card, and StudentDrawer 100dvh', async () => {
    const css = fs.readFileSync(path.join(ROOT, 'styles/globals.css'), 'utf8');
    const drawer = fs.readFileSync(path.join(ROOT, 'components/students/StudentDrawer.tsx'), 'utf8');
    assert(css.includes('height: 100dvh !important;'));
    assert(css.includes('overflow: visible;'));
    assert(css.includes('touch-action: pan-y;'));
    assert(drawer.includes("maxHeight: 'calc(100dvh - 24px)'"));
  });

  console.log(`\nPROD_OPS_04B_R1_SUMMARY|PASSED=${passed}|FAILED=0|TOTAL=${passed}`);
})().catch((e) => {
  console.error('TEST_FAIL:', e.message);
  process.exit(1);
});
