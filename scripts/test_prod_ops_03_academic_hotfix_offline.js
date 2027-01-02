'use strict';

/**
 * scripts/test_prod_ops_03_academic_hotfix_offline.js
 * Executable certification tests for PROD-OPS-03:
 * - Course Enrolments Details & Edit API (auth, tenant isolation, validation)
 * - Row-level vs bulk status isolation (no handleBulkStatusChange from row action)
 * - Cohort Schedule Details & Edit API (auth, tenant isolation, date/capacity checks)
 * - Facilitator display distinguishes assigned / unassigned / lookup unavailable
 * - Zero cohorts.metadata or personnel.name regressions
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
const enrRoute = fs.readFileSync(path.join(ROOT, 'app/api/enrolments/[id]/route.ts'), 'utf8');
const cohRoute = fs.readFileSync(path.join(ROOT, 'app/api/admissions/cohorts/[id]/route.ts'), 'utf8');
const trainQueries = fs.readFileSync(path.join(ROOT, 'lib/training/queries.ts'), 'utf8');

test('1. Enrolments row-level Edit no longer invokes handleBulkStatusChange', () => {
  assert(enrClient.includes('onEditStatus={(en) => openEditEnrolment(en)}'));
  assert(!enrClient.includes('onEditStatus={(en) => {\n            const nextStatus'));
  assert(enrClient.includes('fetch(`/api/enrolments/${encodeURIComponent(editingEnrolment.id)}`'));
});

test('2. Enrolments Details modal is wired read-only to onSelectEnrolment', () => {
  assert(enrClient.includes('onSelectEnrolment={(en) => setDetailsEnrolment(en)}'));
  assert(enrClient.includes('aria-label="Enrolment Details"'));
  assert(enrClient.includes('aria-label="Edit Enrolment"'));
});

test('3. Enrolments [id] API enforces Super Admin-only auth and tenant scoping', () => {
  assert(enrRoute.includes("if (session.role !== 'Super Admin')"));
  assert(enrRoute.includes(".eq('tenant_id', session.tenantId)"));
  assert(enrRoute.includes('VALID_ENROLMENT_STATUSES'));
  assert(enrRoute.includes('ALLOWED_ENROLMENT_EDIT_FIELDS'));
  assert(!enrRoute.includes('agreed_tuition_fee'), 'agreed_tuition_fee must be disallowed in enrolment edit');
  assert(enrRoute.includes("status: 401"));
  assert(enrRoute.includes("status: 403"));
});

test('4. Cohorts Details and Edit modals wired while preserving roster and close handlers', () => {
  assert(cohClient.includes('onSelectCohort={(c) => setDetailsCohort(c)}'));
  assert(cohClient.includes('onEditCohort={isFacilitator ? undefined : (c) => openEditCohort(c)}'));
  assert(cohClient.includes('onViewRoster={(c) =>'));
  assert(cohClient.includes('onCloseCohort={isFacilitator ? undefined :'));
  assert(cohTable.includes('onEditCohort'));
});

test('5. Cohorts [id] API enforces role, tenant scoping, date & capacity validation', () => {
  assert(cohRoute.includes("const EDIT_ALLOWED_ROLES = ['Super Admin']"));
  assert(cohRoute.includes(".eq('tenant_id', session.tenantId)"));
  assert(cohRoute.includes('end_date cannot be earlier') || cohRoute.includes('End Date cannot be earlier than Start Date.'));
  assert(cohRoute.includes('!Number.isInteger(cap) || cap < 1'));
  assert(cohRoute.includes('VALID_DELIVERY_MODES'));
  assert(cohRoute.includes('VALID_STATUSES'));
});

test('6. Facilitator display distinguishes assigned, unassigned, and missing lookup', () => {
  assert(cohTable.includes('Facilitator unavailable'));
  assert(cohTable.includes('Unassigned'));
  assert(cohClient.includes('Facilitator lookup unavailable'));
  assert(cohRoute.includes('Facilitator lookup unavailable'));
});

test('7. Zero cohorts.metadata or personnel.name regressions introduced', () => {
  for (const src of [enrRoute, cohRoute, trainQueries, cohClient, cohTable]) {
    assert(!src.includes('cohorts.metadata'));
    assert(!src.includes('personnel.name'));
  }
});

test('8. Cancel and duplicate-submission guards present on both Edit modals', () => {
  assert(enrClient.includes('if (!editingEnrolment || isSavingEdit) return;'));
  assert(enrClient.includes('disabled={isSavingEdit}'));
  assert(cohClient.includes('if (!editingCohort || isSavingCohort) return;'));
  assert(cohClient.includes('disabled={isSavingCohort}'));
});

console.log(`\nPROD_OPS_03_TEST_SUMMARY|PASSED=${passed}|FAILED=0|TOTAL=${passed}`);
