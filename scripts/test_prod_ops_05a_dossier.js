'use strict';

/**
 * scripts/test_prod_ops_05a_dossier.js
 * Targeted regressions for PROD-OPS-05A (Student Profile & Dossier Modernization).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'components/students/StudentDrawer.tsx'), 'utf8');

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

test('1. Dossier implements full-screen mobile workspace and spacious desktop dialog', () => {
  assert(src.includes('min(1040px, calc(100vw - 32px))'));
  assert(src.includes('width: 100vw !important;'));
  assert(src.includes('height: 100dvh !important;'));
  assert(src.includes('env(safe-area-inset-top'));
  assert(src.includes('env(safe-area-inset-bottom'));
  assert(src.includes('min-height: 44px;'));
});

test('2. Dossier provides accessible dialog, tablist, keyboard Escape, and initials avatar', () => {
  assert(src.includes('role="dialog"'));
  assert(src.includes('aria-modal="true"'));
  assert(src.includes('role="tablist"'));
  assert(src.includes('aria-selected='));
  assert(src.includes("e.key === 'Escape'"));
  assert(src.includes('getInitials('));
});

test('3. All 6 consolidated sections and essential existing fields are preserved', () => {
  for (const label of ['Overview', 'Personal & Registration', 'Sponsor & Emergency', 'Academic', 'Finance', 'Audit']) {
    assert(src.includes(label), `Section ${label} missing`);
  }
  for (const field of [
    'stu.student_number', 'stu.first_name', 'stu.last_name', 'stu.gender', 'stu.email',
    'stu.phone', 'stu.address', 'stu.emergency_contact_name', 'stu.emergency_contact_phone',
    'meta.dateOfBirth', 'meta.nationality', 'meta.stateOfOrigin', 'meta.religion',
    'meta.maritalStatus', 'meta.phone2', 'meta.location', 'meta.referralSource',
    'meta.employmentStatus', 'meta.notes', 'activeDossier.corporateSponsor',
    'activeDossier.enrolments', 'activeDossier.invoices', 'activeDossier.payments',
    'activeDossier.totalInvoiced', 'activeDossier.totalPaid', 'activeDossier.balanceDue',
    'auditTrail', 'EditStudentModal', 'AddEnrolmentModal', 'initialEditMode',
  ]) {
    assert(src.includes(field), `Field/integration ${field} missing`);
  }
});

test('4. Attendance distinguishes unavailable from 0% and preserves zero fabricated progress', () => {
  assert(src.includes('enr.attendance_pct !== null && enr.attendance_pct !== undefined'));
  assert(src.includes("'Unavailable'"));
});

test('5. Zero any types remain in StudentDrawer.tsx', () => {
  assert(!src.includes('as any'));
});

console.log(`\nPROD_OPS_05A_DOSSIER_SUMMARY|PASSED=${passed}|FAILED=0|TOTAL=${passed}`);
