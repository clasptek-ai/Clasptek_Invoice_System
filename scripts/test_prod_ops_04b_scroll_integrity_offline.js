'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'styles/globals.css'), 'utf8');

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

test('1. Batch 1: .cp-modal > form establishes flex-scroll chain (fixes MOB-001)', () => {
  assert(css.includes('.cp-modal > form'));
  assert(css.includes('min-height: 0;'));
  assert(css.includes('overflow: hidden;'));
});

test('2. Batch 1: .cp-modal uses 100dvh, preserves .large (880px) & .doc-modal (900px)', () => {
  assert(css.includes('max-height: calc(100dvh - 24px);'));
  assert(css.includes('.cp-modal.large { max-width: min(880px, calc(100vw - 24px)); }'));
  assert(css.includes('.cp-modal.doc-modal { max-width: min(900px, calc(100vw - 24px)); }'));
});

test('3. Batch 1: safe-area padding, touch-scrolling body & 44px close target', () => {
  assert(css.includes('env(safe-area-inset-top)'));
  assert(css.includes('overscroll-behavior: contain;'));
  assert(css.includes('min-width: 44px;'));
  assert(css.includes('min-height: 44px;'));
});

test('4. Batch 2: .cp-layout, .cp-sidebar, .cp-main-area use 100dvh with 100vh fallback', () => {
  const dvhMatches = css.match(/height: 100dvh;/g) || [];
  assert(dvhMatches.length >= 3, `Expected >= 3 height: 100dvh declarations, got ${dvhMatches.length}`);
  assert(css.includes('height: 100vh;'));
  assert(css.includes('.cp-page-inner'));
});

test('5. Batch 3: Zero double-nested cp-main-area wrappers in app/ pages', () => {
  const pages = [
    'app/attendance/AttendancePageClient.tsx',
    'app/budgets/page.tsx',
    'app/certificate-eligibility/page.tsx',
    'app/certificates/page.tsx',
    'app/expenses/page.tsx',
    'app/facilitator-reports/FacilitatorReportsPageClient.tsx',
    'app/funds-transfers/page.tsx',
    'app/intelligence/page.tsx',
    'app/invoices/page.tsx',
    'app/meetings/MeetingsPageClient.tsx',
    'app/payments/page.tsx',
    'app/payroll/page.tsx',
    'app/preview/journey/page.tsx',
    'app/receivables/page.tsx',
    'app/reports/page.tsx',
  ];
  for (const rel of pages) {
    const s = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert(!s.includes('cp-main-area'), `Nested cp-main-area still present in ${rel}`);
    assert(s.includes('cp-page-inner'), `Missing cp-page-inner in ${rel}`);
  }
});

test('6. DetailsDialog and F01/03A-F1 protections preserved', () => {
  assert(fs.existsSync(path.join(ROOT, 'components/tables/DetailsDialog.tsx')));
  assert(!fs.existsSync(path.join(ROOT, 'app/api/enrolments/[id]/route.ts')));
  assert(!fs.existsSync(path.join(ROOT, 'app/api/admissions/cohorts/[id]/route.ts')));
});

console.log(`\nPROD_OPS_04B_SCROLL_SUMMARY|PASSED=${passed}|FAILED=0|TOTAL=${passed}`);
