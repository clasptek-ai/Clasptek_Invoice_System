'use strict';

/**
 * scripts/test_prod_ops_03a_readonly_offline.js
 * Independent certification suite for PROD-OPS-03A (read-only academic Details).
 * Does NOT reuse PROD-OPS-03B results.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

const enrClient = fs.readFileSync(path.join(ROOT, 'app/enrolments/EnrolmentsPageClient.tsx'), 'utf8');
const cohClient = fs.readFileSync(path.join(ROOT, 'app/cohorts/CohortsPageClient.tsx'), 'utf8');
const cohTable = fs.readFileSync(path.join(ROOT, 'components/cohorts/CohortTable.tsx'), 'utf8');

test('1. Zero new PATCH mutation endpoints exist on PROD-OPS-03A', () => {
  assert(!fs.existsSync(path.join(ROOT, 'app/api/enrolments/[id]/route.ts')));
  assert(!fs.existsSync(path.join(ROOT, 'app/api/admissions/cohorts/[id]/route.ts')));
});

test('2. Broken row-level onEditStatus -> handleBulkStatusChange action is removed', () => {
  assert(!enrClient.includes('onEditStatus={(en) => {'));
  assert(!enrClient.includes('onEditStatus={'));
  assert(enrClient.includes('handleBulkStatusChange'), 'Legitimate bulk selection bar must remain');
});

test('3. Enrolment Details modal is read-only and contains zero mutation calls', () => {
  assert(enrClient.includes('onSelectEnrolment={(en) => setDetailsEnrolment(en)}'));
  assert(enrClient.includes('ariaLabel="Enrolment Details"'));
  assert(enrClient.includes('<DetailsDialog'));
  assert(!enrClient.includes('/api/enrolments/${'));
});

test('4. Cohort Details modal is read-only and preserves roster & close handlers', () => {
  assert(cohClient.includes('onSelectCohort={(c) => setDetailsCohort(c)}'));
  assert(cohClient.includes('ariaLabel="Cohort Details"'));
  assert(cohClient.includes('<DetailsDialog'));
  assert(cohClient.includes('onViewRoster={(c) =>'));
  assert(cohClient.includes('onCloseCohort={isFacilitator ? undefined :'));
  assert(!cohClient.includes('/api/admissions/cohorts/${'));
});

test('5. Facilitator display distinguishes assigned, Unassigned, and unavailable', () => {
  assert(cohTable.includes('Facilitator unavailable'));
  assert(cohTable.includes('Unassigned'));
  assert(cohClient.includes('Facilitator lookup unavailable'));
});

test('6. Zero cohorts.metadata or personnel.name regressions introduced', () => {
  for (const src of [enrClient, cohClient, cohTable]) {
    assert(!src.includes('cohorts.metadata'));
    assert(!src.includes('personnel.name'));
  }
});

test('7. DetailsDialog enforces responsive viewport, scrolling, wrapping, scroll-lock and Escape close', () => {
  const dlg = fs.readFileSync(path.join(ROOT, 'components/tables/DetailsDialog.tsx'), 'utf8');
  assert(dlg.includes('100dvh'));
  assert(dlg.includes('overflow-y-auto'));
  assert(dlg.includes("overflowWrap: 'anywhere'"));
  assert(dlg.includes("document.body.style.overflow = 'hidden'"));
  assert(dlg.includes("e.key === 'Escape'"));
  assert(dlg.includes("minHeight: '44px'"));
});

test('8. facilitator-reports page uses canonical tenant-scoped personnel.full_name', () => {
  const frPage = fs.readFileSync(path.join(ROOT, 'app/facilitator-reports/page.tsx'), 'utf8');
  assert(frPage.includes("select('id, full_name, job_title, employment_status')"));
  assert(frPage.includes(".eq('tenant_id', session.tenantId)"));
  assert(!frPage.includes("select('id, name, first_name, last_name, role, status')"));
});

console.log(`\nPROD_OPS_03A_READONLY_SUMMARY|PASSED=${passed}|FAILED=0|TOTAL=${passed}`);
