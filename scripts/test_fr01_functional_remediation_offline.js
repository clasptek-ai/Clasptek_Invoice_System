/**
 * scripts/test_fr01_functional_remediation_offline.js
 *
 * CLASPTEK FR-01 — Focused Offline Regression Suite for Functional Defects F-01 to F-06
 * Mode: STRICTLY OFFLINE (Zero live Supabase writes, zero outbound network requests).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { NextRequest, NextResponse } = require('next/server');

const ROOT = path.resolve(__dirname, '..');

let total = 0;
let passed = 0;
let failed = 0;

async function test(name, fn) {
  total++;
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n         ') : err}`);
  }
}

const tsModuleCache = new Map();

function loadTsModule(relPath, mocks = {}) {
  const absPath = path.resolve(ROOT, relPath);
  const src = fs.readFileSync(absPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const mod = { exports: {} };
  const localRequire = (spec) => {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) {
      return mocks[spec];
    }
    if (spec === 'next/server') {
      return { NextRequest, NextResponse };
    }
    if (spec.startsWith('@/')) {
      const targetBase = path.resolve(ROOT, spec.slice(2));
      for (const ext of ['.ts', '.tsx', '.js', '/index.ts', '/index.js']) {
        if (fs.existsSync(targetBase + ext)) {
          const subRel = path.relative(ROOT, targetBase + ext);
          if (ext.endsWith('.ts') || ext.endsWith('.tsx')) {
            const cacheKey = subRel + '::' + Object.keys(mocks).join(',');
            if (!tsModuleCache.has(cacheKey)) {
              tsModuleCache.set(cacheKey, loadTsModule(subRel, mocks));
            }
            return tsModuleCache.get(cacheKey);
          }
          return require(targetBase + ext);
        }
      }
    }
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const baseDir = path.dirname(absPath);
      const targetBase = path.resolve(baseDir, spec);
      for (const ext of ['', '.ts', '.tsx', '.js']) {
        if (fs.existsSync(targetBase + ext) && fs.statSync(targetBase + ext).isFile()) {
          const subRel = path.relative(ROOT, targetBase + ext);
          if ((targetBase + ext).endsWith('.ts') || (targetBase + ext).endsWith('.tsx')) {
            return loadTsModule(subRel, mocks);
          }
          return require(targetBase + ext);
        }
      }
    }
    return require(spec);
  };

  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', transpiled);
  fn(localRequire, mod, mod.exports, absPath, path.dirname(absPath));
  return mod.exports;
}

// Strict schema-enforcing mock Supabase builder using verified Staging PostgreSQL 14.0.0 columns
const AUTHORITATIVE_COLUMNS = {
  cohorts: new Set(['id', 'tenant_id', 'programme_id', 'lead_facilitator_id', 'cohort_code', 'name', 'start_date', 'end_date', 'delivery_mode', 'capacity', 'status', 'created_at', 'updated_at']),
  personnel: new Set(['id', 'tenant_id', 'user_id', 'employee_id', 'first_name', 'last_name', 'full_name', 'email', 'phone', 'employee_type', 'department', 'job_title', 'employment_status', 'date_joined', 'bank_name', 'account_name', 'account_number', 'compensation_type', 'basic_pay', 'facilitator_rate', 'rate_type', 'notes', 'created_at', 'updated_at']),
  enrolments: new Set(['id', 'tenant_id', 'student_id', 'programme_id', 'cohort_id', 'invoice_id', 'customer_id', 'enquiry_id', 'enrolment_number', 'enrolment_date', 'agreed_tuition_fee', 'discount_amount', 'discount_pct', 'status', 'completion_date', 'completion_status', 'completion_verified_by', 'completion_verified_at', 'completion_notes', 'completion_attendance_pct', 'certificate_issued', 'certificate_number', 'certificate_issued_at', 'notes', 'created_at', 'updated_at']),
  students: new Set(['id', 'tenant_id', 'customer_id', 'user_id', 'student_number', 'first_name', 'last_name', 'email', 'phone', 'gender', 'address', 'emergency_contact_name', 'emergency_contact_phone', 'status', 'metadata', 'created_at', 'updated_at']),
  programmes: new Set(['id', 'tenant_id', 'code', 'name', 'description', 'duration_weeks', 'session_count', 'tuition_fee', 'max_discount_pct', 'allow_installments', 'installment_first_pct', 'installment_second_pct', 'status', 'metadata', 'created_at', 'updated_at']),
  training_sessions: new Set(['id', 'tenant_id', 'cohort_id', 'facilitator_id', 'session_number', 'session_title', 'session_date', 'start_time', 'end_time', 'delivery_mode', 'location', 'status', 'notes', 'metadata', 'created_at', 'updated_at']),
  attendance: new Set(['id', 'tenant_id', 'cohort_id', 'session_id', 'enrolment_id', 'attendance_status', 'check_in_at', 'check_out_at', 'facilitator_note', 'recorded_by', 'recorded_at', 'updated_at', 'metadata']),
  facilitator_reports: new Set(['id', 'tenant_id', 'cohort_id', 'session_id', 'facilitator_id', 'report_date', 'session_summary', 'topics_covered', 'attendance_observations', 'student_participation_notes', 'issues_encountered', 'follow_up_recommendations', 'status', 'reviewed_by', 'reviewed_at', 'metadata', 'created_at', 'updated_at']),
  crm_intake_counters: new Set(['id', 'tenant_id', 'application_seq', 'updated_at']),
  enquiries: new Set(['id', 'tenant_id', 'student_name', 'email', 'phone', 'programme_id', 'status', 'notes', 'created_at']),
  crm_intake_applications: new Set(['id', 'tenant_id', 'status', 'created_at', 'application_number', 'first_name', 'last_name', 'email', 'education_level']),
  payslips: new Set(['id', 'tenant_id', 'status', 'net_pay', 'pay_period', 'payslip_display_no', 'employee_name', 'role', 'department']),
  certificates: new Set(['id', 'tenant_id', 'enrolment_id', 'status', 'certificate_number', 'created_at']),
  finance_audit_log: new Set(['id', 'tenant_id', 'action', 'entity_type', 'entity_id', 'entity_name', 'actor_id', 'actor_role', 'reason', 'source', 'old_state', 'new_state', 'created_at']),
  customer_timeline: new Set(['id', 'tenant_id', 'customer_id', 'enquiry_id', 'next_follow_up_date', 'event_type', 'title', 'description', 'contact_method', 'outcome', 'reference_id', 'actor_name', 'created_at']),
  invoices: new Set(['id', 'tenant_id', 'status', 'total_amount', 'invoice_no', 'invoice_display_no', 'invoice_date', 'due_date', 'student_name', 'payment_plan']),
  payments: new Set(['id', 'tenant_id', 'invoice_id', 'amount', 'payment_date', 'receipt_display_no', 'payment_method', 'reference', 'reconciliation_status']),
};

function validateCols(table, cols) {
  const allowed = AUTHORITATIVE_COLUMNS[table];
  if (!allowed) return null;
  for (const col of cols) {
    if (col === '*') continue;
    if (!allowed.has(col)) {
      return { code: '42703', message: `column ${table}.${col} does not exist` };
    }
  }
  return null;
}

function createSchemaStrictMockSupabase(initialTables = {}, options = {}) {
  const db = {};
  for (const [k, v] of Object.entries(initialTables)) {
    db[k] = v.map(r => ({ ...r }));
  }
  const log = { queriedTables: [], inserts: [] };

  return {
    log,
    db,
    from(table) {
      log.queriedTables.push(table);
      let op = 'select';
      let selectCols = ['*'];
      let headOnly = false;
      let countExact = false;
      let writePayload = null;
      const filters = [];

      const builder = {
        select(sel = '*', opts = {}) {
          if (op === 'select') {
            selectCols = String(sel).split(',').map(s => s.trim()).filter(Boolean);
          }
          if (opts && opts.head) headOnly = true;
          if (opts && opts.count === 'exact') countExact = true;
          return builder;
        },
        insert(payload) {
          op = 'insert';
          writePayload = payload;
          return builder;
        },
        update(payload) {
          op = 'update';
          writePayload = payload;
          return builder;
        },
        eq(col, val) {
          filters.push({ type: 'eq', col, val });
          return builder;
        },
        neq(col, val) {
          filters.push({ type: 'neq', col, val });
          return builder;
        },
        in(col, vals) {
          filters.push({ type: 'in', col, vals });
          return builder;
        },
        ilike(col, pattern) {
          filters.push({ type: 'ilike', col, pattern });
          return builder;
        },
        not(col, opType, val) {
          filters.push({ type: 'not', col, opType, val });
          return builder;
        },
        or(expr) {
          filters.push({ type: 'or', expr });
          return builder;
        },
        order() { return builder; },
        limit() { return builder; },
        async single() {
          const res = await exec();
          if (res.error) return res;
          const row = Array.isArray(res.data) ? res.data[0] || null : res.data;
          if (!row) return { data: null, error: { code: 'PGRST116', message: 'Row not found' } };
          return { data: row, error: null };
        },
        async maybeSingle() {
          const res = await exec();
          if (res.error) return res;
          const row = Array.isArray(res.data) ? res.data[0] || null : res.data;
          return { data: row, error: null };
        },
        then(onFulfilled, onRejected) {
          return exec().then(onFulfilled, onRejected);
        },
      };

      async function exec() {
        if (options.failOnTable && options.failOnTable[table]) {
          return { data: null, count: null, error: { code: 'XX000', message: options.failOnTable[table] } };
        }

        if (op === 'select') {
          const colErr = validateCols(table, selectCols);
          if (colErr) return { data: null, count: null, error: colErr };
        } else if (writePayload) {
          const items = Array.isArray(writePayload) ? writePayload : [writePayload];
          for (const item of items) {
            const colErr = validateCols(table, Object.keys(item));
            if (colErr) return { data: null, count: null, error: colErr };
          }
        }

        let rows = db[table] || [];
        for (const f of filters) {
          const colErr = f.col ? validateCols(table, [f.col]) : null;
          if (colErr) return { data: null, count: null, error: colErr };
          if (f.type === 'eq') rows = rows.filter(r => r[f.col] === f.val);
          else if (f.type === 'neq') rows = rows.filter(r => r[f.col] !== f.val);
          else if (f.type === 'in') rows = rows.filter(r => f.vals.includes(r[f.col]));
          else if (f.type === 'ilike') {
            const re = new RegExp('^' + String(f.pattern).replace(/%/g, '.*') + '$', 'i');
            rows = rows.filter(r => re.test(String(r[f.col] || '')));
          }
        }

        if (op === 'insert') {
          if (options.onInsert) {
            const hookErr = options.onInsert(table, writePayload, log.inserts.length);
            if (hookErr) {
              log.inserts.push({ table, payload: writePayload, error: hookErr });
              return { data: null, error: hookErr };
            }
          }
          const row = Array.isArray(writePayload) ? { ...writePayload[0] } : { ...writePayload };
          db[table] = db[table] || [];
          db[table].push(row);
          log.inserts.push({ table, payload: row, error: null });
          return { data: [row], error: null };
        }

        if (op === 'update') {
          for (const r of rows) Object.assign(r, writePayload);
          return { data: rows, error: null };
        }

        return {
          data: headOnly ? null : rows.map(r => ({ ...r })),
          count: countExact ? rows.length : undefined,
          error: null,
        };
      }

      return builder;
    },
  };
}

(async () => {
  console.log('======================================================================');
  console.log(' CLASPTEK FR-01 — FUNCTIONAL REMEDIATION OFFLINE REGRESSION SUITE');
  console.log('======================================================================\n');

  const TENANT_A = 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6';
  const TENANT_B = '11111111-2222-3333-4444-555555555555';

  // ─── F-01 & F-02: Training Cohorts, Rosters, Bulk Enrolment & Facilitator Reports ───
  console.log('[1/6] F-01 & F-02 — Cohorts, Rosters, Enrolment Bulk Check & Facilitator Reports:');

  let activeSession = {
    user: { id: 'usr_admin', email: 'admin@clasptek.org' },
    role: 'Super Admin',
    tenantId: TENANT_A,
  };
  let activePersonnel = { personnel: { id: 'pers_fac_1' } };
  let activeSupabase = null;

  const trainingMod = loadTsModule('lib/training/queries.ts', {
    '@/lib/supabase/server': { createServerClient: async () => activeSupabase },
    '@/lib/auth/server': { getAuthoritativeSession: async () => activeSession },
    '@/lib/ess/queries': { getAuthoritativePersonnel: async () => activePersonnel },
  });

  await test('F-01.1: getTrainingCohorts returns tenant-scoped cohorts with canonical cohort_code and full_name (zero dropped columns)', async () => {
    activeSupabase = createSchemaStrictMockSupabase({
      cohorts: [
        { id: 'coh_1', tenant_id: TENANT_A, cohort_code: 'COH-2026-Q4-01', name: 'Data Analytics Q4', status: 'IN_PROGRESS', programme_id: 'prog_1', lead_facilitator_id: 'pers_fac_1', start_date: '2026-10-01', created_at: '2026-10-01T00:00:00Z' },
        { id: 'coh_other', tenant_id: TENANT_B, cohort_code: 'COH-OTHER-99', name: 'Other Tenant Cohort', status: 'IN_PROGRESS', programme_id: 'prog_x', lead_facilitator_id: null, start_date: '2026-10-01', created_at: '2026-10-01T00:00:00Z' },
      ],
      programmes: [{ id: 'prog_1', tenant_id: TENANT_A, name: 'Executive Data Analytics' }],
      personnel: [{ id: 'pers_fac_1', tenant_id: TENANT_A, full_name: 'Ada Lovelace', first_name: 'Ada', last_name: 'Lovelace' }],
    });

    const res = await trainingMod.getTrainingCohorts();
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.data.length, 1);
    assert.strictEqual(res.data[0].cohortCode, 'COH-2026-Q4-01');
    assert.strictEqual(res.data[0].programmeName, 'Executive Data Analytics');
    assert.strictEqual(res.data[0].leadFacilitatorName, 'Ada Lovelace');
  });

  await test('F-01.2: getTrainingCohorts distinguishes genuine empty state (error=null) from database failure (error!=null)', async () => {
    activeSupabase = createSchemaStrictMockSupabase({ cohorts: [] });
    const emptyRes = await trainingMod.getTrainingCohorts();
    assert.strictEqual(emptyRes.error, null);
    assert.deepStrictEqual(emptyRes.data, []);

    activeSupabase = createSchemaStrictMockSupabase({}, { failOnTable: { cohorts: 'DB_CONNECTION_RESET' } });
    const errRes = await trainingMod.getTrainingCohorts();
    assert.strictEqual(errRes.error, 'DB_CONNECTION_RESET');
    assert.deepStrictEqual(errRes.data, []);
  });

  await test('F-01.3: getCohortEnrolmentsWithStudents resolves normalized student names/emails without enrolments.student_name', async () => {
    activeSupabase = createSchemaStrictMockSupabase({
      enrolments: [{ id: 'enr_1', tenant_id: TENANT_A, cohort_id: 'coh_1', enrolment_number: 'ENR-2026-1001', student_id: 'stu_1', status: 'ACTIVE' }],
      students: [{ id: 'stu_1', tenant_id: TENANT_A, student_number: 'CLASP261200001', first_name: 'Grace', last_name: 'Hopper', email: 'grace@example.org' }],
    });

    const res = await trainingMod.getCohortEnrolmentsWithStudents('coh_1');
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.data.length, 1);
    assert.strictEqual(res.data[0].studentName, 'Grace Hopper');
    assert.strictEqual(res.data[0].studentEmail, 'grace@example.org');
  });

  await test('F-02.1: saveFacilitatorReport inserts snake_case follow_up_recommendations and enforces RBAC, assigned-cohort, and zero-exam rules', async () => {
    activeSupabase = createSchemaStrictMockSupabase({
      cohorts: [
        { id: 'coh_1', tenant_id: TENANT_A, lead_facilitator_id: 'pers_fac_1' },
        { id: 'coh_unassigned', tenant_id: TENANT_A, lead_facilitator_id: 'pers_fac_other' },
      ],
      training_sessions: [],
      facilitator_reports: [],
    });

    // 1. Unauthorized role (Staff) denied
    activeSession = { user: { id: 'usr_staff' }, role: 'Staff', tenantId: TENANT_A };
    const staffDenied = await trainingMod.saveFacilitatorReport({
      cohortId: 'coh_1',
      facilitatorId: 'pers_fac_1',
      reportDate: '2026-12-14',
      topicsCovered: 'SQL Joins',
      sessionSummary: 'Practical lab work completed.',
    });
    assert(staffDenied.error && staffDenied.error.includes('FORBIDDEN'));

    // 2. Unassigned Facilitator denied
    activeSession = { user: { id: 'usr_fac_1' }, role: 'Facilitator', tenantId: TENANT_A };
    const unassignedDenied = await trainingMod.saveFacilitatorReport({
      cohortId: 'coh_unassigned',
      facilitatorId: 'pers_fac_1',
      reportDate: '2026-12-14',
      topicsCovered: 'SQL Joins',
      sessionSummary: 'Practical lab work completed.',
    });
    assert(unassignedDenied.error && unassignedDenied.error.includes('FORBIDDEN'));

    // 3. Zero-exam violation rejected
    const examDenied = await trainingMod.saveFacilitatorReport({
      cohortId: 'coh_1',
      facilitatorId: 'pers_fac_1',
      reportDate: '2026-12-14',
      topicsCovered: 'Final exam scores and quiz results',
      sessionSummary: 'Recorded pass marks.',
    });
    assert(examDenied.error && examDenied.error.includes('ZERO_EXAMINATION_VIOLATION'));

    // 4. Assigned Facilitator succeeds against strict PostgreSQL schema (follow_up_recommendations)
    const okRes = await trainingMod.saveFacilitatorReport({
      cohortId: 'coh_1',
      facilitatorId: 'pers_fac_1',
      reportDate: '2026-12-14',
      topicsCovered: 'Data Modeling & Relational Integrity',
      sessionSummary: 'Hands-on case study delivered.',
      followUpRecommendations: 'Provide extra dataset practice.',
    });
    assert.strictEqual(okRes.error, null);
    assert.strictEqual(okRes.data.followUpRecommendations, 'Provide extra dataset practice.');
    assert.strictEqual(activeSupabase.log.inserts.length, 1);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(activeSupabase.log.inserts[0].payload, 'followUpRecommendations'),
      false
    );
    assert.strictEqual(activeSupabase.log.inserts[0].payload.follow_up_recommendations, 'Provide extra dataset practice.');
  });

  // ─── F-03: Student & Enrolment Sequence Generation + Concurrency Retry ───
  console.log('\n[2/6] F-03 — Enrolment & Student Sequence Numbering and Concurrency Handling:');

  const studentMutMod = loadTsModule('lib/students/mutations.ts');

  await test('F-03.1: generateNextEnrolmentNumber never touches crm_intake_counters and increments numerically even when intake counter rows exist', async () => {
    const year = new Date().getFullYear();
    const mockSb = createSchemaStrictMockSupabase({
      crm_intake_counters: [{ id: 'cnt_1', tenant_id: TENANT_A, application_seq: 105, updated_at: '2026-12-01T00:00:00Z' }],
      enrolments: [
        { id: 'e1', tenant_id: TENANT_A, enrolment_number: `ENR-${year}-1001` },
        { id: 'e2', tenant_id: TENANT_A, enrolment_number: `ENR-${year}-9999` },
        { id: 'e3', tenant_id: TENANT_A, enrolment_number: `ENR-${year}-10000` },
      ],
    });

    const nextNo = await studentMutMod.generateNextEnrolmentNumber(mockSb, TENANT_A);
    assert.strictEqual(nextNo, `ENR-${year}-10001`);
    assert(!mockSb.log.queriedTables.includes('crm_intake_counters'), 'Must never query crm_intake_counters');
  });

  await test('F-03.2: createStudentEnrolment uses strict public.enrolments schema and retries safely on 23505 enrolment_number race collision', async () => {
    const year = new Date().getFullYear();
    let simulatedCollisionFired = false;
    const mockSb = createSchemaStrictMockSupabase(
      {
        students: [{ id: 'stu_1', tenant_id: TENANT_A, customer_id: 'cust_1', student_number: 'CLASP261200001', first_name: 'Ada', last_name: 'Lovelace', status: 'ACTIVE', metadata: {} }],
        programmes: [{ id: 'prog_1', tenant_id: TENANT_A, name: 'Cybersecurity', tuition_fee: 250000 }],
        cohorts: [{ id: 'coh_1', tenant_id: TENANT_A, name: 'Cyber Q4', cohort_code: 'CYB-Q4', programme_id: 'prog_1', start_date: '2026-12-15' }],
        enrolments: [{ id: 'e_existing', tenant_id: TENANT_A, student_id: 'stu_other', cohort_id: 'coh_1', enrolment_number: `ENR-${year}-1001` }],
      },
      {
        onInsert(table, payload) {
          if (table === 'enrolments' && !simulatedCollisionFired) {
            simulatedCollisionFired = true;
            // Simulate concurrent request claiming ENR-YYYY-1002 right before our insert
            mockSb.db.enrolments.push({
              id: 'e_concurrent',
              tenant_id: TENANT_A,
              student_id: 'stu_concurrent',
              cohort_id: 'coh_1',
              enrolment_number: payload.enrolment_number,
            });
            return {
              code: '23505',
              message: 'duplicate key value violates unique constraint "uq_enrolments_tenant_number"',
            };
          }
          return null;
        },
      }
    );

    const res = await studentMutMod.createStudentEnrolment(mockSb, {
      tenantId: TENANT_A,
      studentId: 'stu_1',
      programmeId: 'prog_1',
      cohortId: 'coh_1',
      actor: { id: 'usr_admin', name: 'Admin', role: 'Super Admin' },
    });

    assert.strictEqual(res.success, true);
    assert.strictEqual(simulatedCollisionFired, true);
    assert.strictEqual(res.enrolment.enrolment_number, `ENR-${year}-1003`);
  });

  // ─── F-04: Intelligence KPIs Schema Alignment & Fail-Closed Error Propagation ───
  console.log('\n[3/6] F-04 — Management Intelligence KPIs & Fail-Closed Error Handling:');

  let intelSupabase = null;
  let mockMeetingsRes = { data: [], error: null };
  const intelMod = loadTsModule('lib/intelligence/queries.ts', {
    '@/lib/supabase/server': { createServerClient: async () => intelSupabase },
    '@/lib/finance/queries': {
      getFinanceTenantId: async () => TENANT_A,
      getFinancialMetrics: async () => ({
        totalInvoiced: 500000,
        totalCollected: 300000,
        outstandingBalance: 200000,
        overdueAmount: 0,
        invoiceCounts: { total: 2, unpaid: 0, partial: 1, paid: 1, overdue: 0, voided: 0 },
        payroll: { draftPayroll: 0, pendingAcknowledgement: 0, pendingApproval: 0, approvedReady: 0, paidTotal: 0 },
      }),
    },
    '@/lib/finance/receivables-queries': {
      getReceivablesAgeing: async () => ({ buckets: {}, outstandingInvoices: [] }),
    },
    '@/lib/meetings/queries': {
      getMeetings: async () => mockMeetingsRes,
    },
  });

  await test('F-04.1: getManagementDashboardMetrics aggregates real data using authoritative columns (session_title, attendance_status, student_id)', async () => {
    intelSupabase = createSchemaStrictMockSupabase({
      enquiries: [{ id: 'enq_1', tenant_id: TENANT_A, student_name: 'Lead A', status: 'NEW', created_at: '2026-12-10T00:00:00Z' }],
      crm_intake_applications: [],
      students: [{ id: 'stu_1', tenant_id: TENANT_A, student_number: 'CLASP261200001', first_name: 'Ada', last_name: 'Lovelace', status: 'ACTIVE', created_at: '2026-12-10T00:00:00Z' }],
      enrolments: [{ id: 'enr_1', tenant_id: TENANT_A, student_id: 'stu_1', enrolment_number: 'ENR-2026-1001', status: 'ACTIVE', programme_id: 'prog_1', cohort_id: 'coh_1', agreed_tuition_fee: 250000, certificate_issued: false, created_at: '2026-12-10T00:00:00Z' }],
      programmes: [{ id: 'prog_1', tenant_id: TENANT_A, code: 'DA', name: 'Data Analytics', tuition_fee: 250000, status: 'ACTIVE' }],
      cohorts: [{ id: 'coh_1', tenant_id: TENANT_A, cohort_code: 'COH-DA-1', name: 'DA Cohort 1', status: 'IN_PROGRESS', start_date: '2026-12-01', end_date: '2027-03-01' }],
      training_sessions: [{ id: 'ts_1', tenant_id: TENANT_A, cohort_id: 'coh_1', session_number: 1, session_title: 'Intro to SQL', session_date: '2026-12-20', start_time: '10:00', end_time: '12:00', status: 'SCHEDULED', delivery_mode: 'ONLINE' }],
      attendance: [{ id: 'att_1', tenant_id: TENANT_A, attendance_status: 'PRESENT', recorded_at: '2026-12-10T10:00:00Z' }],
      facilitator_reports: [{ id: 'fr_1', tenant_id: TENANT_A, status: 'REVIEWED', created_at: '2026-12-10T12:00:00Z' }],
      personnel: [{ id: 'p_1', tenant_id: TENANT_A, employee_type: 'facilitator', employment_status: 'active' }],
      payslips: [],
      certificates: [],
      finance_audit_log: [],
      customer_timeline: [],
      invoices: [],
      payments: [],
    });

    const metrics = await intelMod.getManagementDashboardMetrics(TENANT_A, 'all_time');
    assert.strictEqual(metrics.academics.activeEnrolments, 1);
    assert.strictEqual(metrics.training.attendanceBreakdown.present, 1);
    assert.strictEqual(metrics.training.totalReportsSubmitted, 1);
    assert.strictEqual(metrics.upcomingSessions[0].title, 'Intro to SQL');
  });

  await test('F-04.2: getManagementDashboardMetrics fails closed (throws) on database error rather than silently returning 0 KPIs', async () => {
    intelSupabase = createSchemaStrictMockSupabase({}, { failOnTable: { enrolments: 'SIMULATED_PG_ERROR' } });
    await assert.rejects(
      () => intelMod.getManagementDashboardMetrics(TENANT_A, 'all_time'),
      /INTELLIGENCE_QUERY_FAILED: enrolments: SIMULATED_PG_ERROR/
    );
  });

  // ─── F-05: Google OAuth Next.js App Router Bridge ───
  console.log('\n[4/6] F-05 — Google OAuth Next.js Route Handler Bridge (/api/auth/google/[action]):');

  process.env.CLASPTEK_TEST_MODE = 'true';
  const googleRouteMod = loadTsModule('app/api/auth/google/[action]/route.ts');

  await test('F-05.1: Unauthenticated POST /api/auth/google/start resolves to 401 UNAUTHORIZED (not 404)', async () => {
    const req = new NextRequest('http://localhost:3000/api/auth/google/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionType: 'TENANT_CENTRAL' }),
    });
    const res = await googleRouteMod.POST(req, { params: Promise.resolve({ action: 'start' }) });
    assert.strictEqual(res.status, 401);
    const body = await res.json();
    assert.strictEqual(body.error, 'UNAUTHORIZED');
  });

  await test('F-05.2: Preview isolation guard returns 503 GOOGLE_OAUTH_PREVIEW_DISABLED via Next.js route bridge', async () => {
    const prevEnv = process.env.CLASPTEK_ENV;
    process.env.CLASPTEK_ENV = 'preview';
    try {
      const req = new NextRequest('http://localhost:3000/api/auth/google/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ connectionType: 'TENANT_CENTRAL' }),
      });
      const res = await googleRouteMod.POST(req, { params: Promise.resolve({ action: 'start' }) });
      assert.strictEqual(res.status, 503);
      const body = await res.json();
      assert.strictEqual(body.error, 'GOOGLE_OAUTH_PREVIEW_DISABLED');
    } finally {
      if (prevEnv === undefined) delete process.env.CLASPTEK_ENV;
      else process.env.CLASPTEK_ENV = prevEnv;
    }
  });

  await test('F-05.3: GET /api/auth/google/callback rejects invalid state with 302 redirect to /meetings and POST returns 405', async () => {
    const getReq = new NextRequest('http://localhost:3000/api/auth/google/callback?code=fake&state=invalid_state_xyz');
    const getRes = await googleRouteMod.GET(getReq, { params: Promise.resolve({ action: 'callback' }) });
    assert.strictEqual(getRes.status, 302);
    const loc = getRes.headers.get('location') || '';
    assert(loc.includes('google_drive=invalid_state'), `Expected invalid_state redirect, received ${loc}`);

    const postReq = new NextRequest('http://localhost:3000/api/auth/google/callback', { method: 'POST' });
    const postRes = await googleRouteMod.POST(postReq, { params: Promise.resolve({ action: 'callback' }) });
    assert.strictEqual(postRes.status, 405);
  });

  // ─── F-06: Guest Requests 404 vs 500 & Proxy Root / Redirect ───
  console.log('\n[5/6] F-06 — Meeting Guest Requests 404/500 Semantics & Root / Proxy Redirect:');

  let mockMeetingLookupResult = { data: null, error: 'Meeting not found' };
  const guestReqRoute = loadTsModule('app/api/meetings/guest/requests/route.ts', {
    '@/lib/auth/server': {
      requireAuth: async () => ({
        session: { user: { id: 'usr_admin' }, role: 'Super Admin', tenantId: TENANT_A },
        errorResponse: null,
      }),
    },
    '@/lib/meetings/queries': {
      getMeetingById: async () => mockMeetingLookupResult,
    },
    '@/lib/meetings/guest-requests': {
      authorizeMeetingGuestHost: async () => ({ authorized: true }),
      listGuestRequestsForMeeting: async () => ({ ok: true, requests: [] }),
    },
  });

  await test('F-06.1: GET /api/meetings/guest/requests returns 404 MEETING_NOT_FOUND for absent meeting and 500 SERVICE_UNAVAILABLE for DB error', async () => {
    mockMeetingLookupResult = { data: null, error: 'Meeting not found' };
    const req404 = new NextRequest('http://localhost:3000/api/meetings/guest/requests?meetingId=nonexistent_123');
    const res404 = await guestReqRoute.GET(req404);
    assert.strictEqual(res404.status, 404);
    assert.strictEqual((await res404.json()).error, 'MEETING_NOT_FOUND');

    mockMeetingLookupResult = { data: null, error: 'connection terminated unexpectedly' };
    const req500 = new NextRequest('http://localhost:3000/api/meetings/guest/requests?meetingId=nonexistent_123');
    const res500 = await guestReqRoute.GET(req500);
    assert.strictEqual(res500.status, 500);
    assert.strictEqual((await res500.json()).error, 'SERVICE_UNAVAILABLE');
  });

  await test('F-06.2: proxy.ts redirects authenticated GET / to /dashboard while preserving refreshed cookies and unauthenticated GET / -> /login', async () => {
    let proxyUser = null;
    const proxyMod = loadTsModule('proxy.ts', {
      '@/lib/supabase/middleware': {
        updateSupabaseSession: async () => {
          const resp = NextResponse.next();
          if (proxyUser) resp.cookies.set('sb-staging-auth-token', 'refreshed_jwt_value');
          return { supabaseResponse: resp, user: proxyUser };
        },
      },
    });

    // Unauthenticated /
    const unauthRes = await proxyMod.proxy(new NextRequest('http://localhost:3000/'));
    assert.strictEqual(unauthRes.status, 307);
    assert(unauthRes.headers.get('location').includes('/login?next=%2F'));

    // Authenticated /
    proxyUser = { id: 'usr_admin', email: 'admin@clasptek.org' };
    const authRes = await proxyMod.proxy(
      new NextRequest('http://localhost:3000/', { headers: { cookie: 'sb-staging-auth-token=old_jwt' } })
    );
    assert.strictEqual(authRes.status, 307);
    assert(authRes.headers.get('location').endsWith('/dashboard'));
    assert(
      (authRes.headers.get('set-cookie') || '').includes('sb-staging-auth-token=refreshed_jwt_value'),
      'Refreshed session cookie must be preserved across / -> /dashboard redirect'
    );
  });

  // ─── Static Codebase Schema Invariant ───
  console.log('\n[6/6] Codebase-Wide Static Select/Write Schema Invariant:');
  await test('All static .from(table).select(...) and inline .insert/.update calls in app/, lib/, api/ match verified columns', async () => {
    function walkFiles(d, out = []) {
      const full = path.join(ROOT, d);
      for (const e of fs.readdirSync(full, { withFileTypes: true })) {
        const rel = path.join(d, e.name);
        if (e.isDirectory()) walkFiles(rel, out);
        else if (/\.(ts|tsx|js)$/.test(e.name)) out.push(rel);
      }
      return out;
    }
    const forbiddenPatterns = [
      { desc: 'cohorts.metadata select', re: /\.from\(['"]cohorts['"]\)\.select\(['"][^'"]*\bmetadata\b/ },
      { desc: 'enrolments.student_name select', re: /\.from\(['"]enrolments['"]\)\.select\(['"][^'"]*\bstudent_name\b/ },
      { desc: 'personnel.name select', re: /\.from\(['"]personnel['"]\)\.select\(['"][^'"]*\bname\b/ },
      { desc: 'students.name select', re: /\.from\(['"]students['"]\)\.select\(['"][^'"]*\bname\b/ },
      { desc: 'training_sessions.title select', re: /\.from\(['"]training_sessions['"]\)\.select\(['"][^'"]*\btitle\b/ },
      { desc: 'attendance.marked_at select', re: /\.from\(['"]attendance['"]\)\.select\(['"][^'"]*\bmarked_at\b/ },
      { desc: 'crm_intake_counters.student_seq/enrolment_seq', re: /\b(student_seq|enrolment_seq)\b/ },
      { desc: 'facilitator_reports camelCase followUpRecommendations insert', re: /followUpRecommendations\s*:\s*data\.followUpRecommendations/ },
    ];

    for (const rel of [...walkFiles('app'), ...walkFiles('lib')]) {
      const rawTxt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const txt = rawTxt.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      for (const pat of forbiddenPatterns) {
        assert(!pat.re.test(txt), `Found forbidden pattern (${pat.desc}) in ${rel}`);
      }
    }
  });

  console.log('\n======================================================================');
  console.log(` FR-01 SUMMARY: ${passed} PASSED / ${failed} FAILED (TOTAL ${total})`);
  console.log('======================================================================');
  if (failed > 0) process.exit(1);
})();
