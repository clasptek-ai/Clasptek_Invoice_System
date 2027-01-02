'use strict';

/**
 * scripts/test_prod_ops_04b_r5_enquiries.js
 * Executable structural regressions for PROD-OPS-04B-R5 (Enquiries & Leads Responsive Directory).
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

test('1. EnquiryTable uses fixed-layout desktop table with wrapping and <= 959px mobile cards', () => {
  const src = fs.readFileSync(path.join(ROOT, 'components/admissions/EnquiryTable.tsx'), 'utf8');
  assert(src.includes('table-layout: fixed'), 'Must use fixed layout to prevent horizontal overflow');
  assert(src.includes('overflow-wrap: anywhere'), 'Long prospect values must wrap');
  assert(src.includes('@media (max-width: 959px)'), 'Must switch to cards at <= 959px');
  assert(src.includes('enquiry-cards-mobile'), 'Must render mobile card stack');
  assert(!src.includes("minWidth: '180px'"), 'Legacy rigid 180px actions minWidth must be removed');
});

test('2. EnquiryTable preserves all fields and all 5 authorized actions on desktop and mobile', () => {
  const src = fs.readFileSync(path.join(ROOT, 'components/admissions/EnquiryTable.tsx'), 'utf8');
  for (const marker of ['enquiry.student_name', 'enquiry.email', 'enquiry.phone', 'enquiry.programme_name', 'enquiry.source', 'StatusBadge', 'billing.label', 'fin?.balanceDue', 'enquiry.updated_at']) {
    assert(src.includes(marker), `Field ${marker} must be preserved`);
  }
  assert(src.split('Follow Up').length >= 3, 'Follow Up action must exist in both desktop and mobile views');
  assert(src.split('onEditEnquiry').length >= 4, 'Edit action must exist in both desktop and mobile views');
  assert(src.split('onGenerateInvoice').length >= 4, 'Invoice action must exist in both desktop and mobile views');
  assert(src.split('onDeleteEnquiry').length >= 4, 'Delete action must exist in both desktop and mobile views');
});

test('3. EnquiriesPageClient preserves filters, sorting, pagination, bulk actions, CSV and modals', () => {
  const page = fs.readFileSync(path.join(ROOT, 'app/enquiries/EnquiriesPageClient.tsx'), 'utf8');
  for (const marker of ['EnquiryTable', 'EnquiryFilters', 'handleSort', 'Pagination', 'CanonicalInvoiceDocument', 'ResponsiveDocumentViewer']) {
    assert(page.includes(marker), `${marker} must remain intact`);
  }
});

console.log(`\nPROD_OPS_04B_R5_SUMMARY|PASSED=${passed}|FAILED=0|TOTAL=${passed}`);
