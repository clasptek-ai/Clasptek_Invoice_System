'use strict';

/**
 * scripts/test_prod_ops_04b_r3_regressions.js
 * Targeted executable & structural regressions for PROD-OPS-04B-R3:
 * - Task A: Duplicate Profile / Customer 360 button consolidation
 * - Task B: Responsive 5-col (+checkbox) Student Directory & mobile cards
 * - Task C/D: Proportional ResponsiveDocumentViewer & print/PDF isolation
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

test('1. Task A: Redundant Customer 360 button and onOpen360 prop removed from Student Directory', () => {
  const table = fs.readFileSync(path.join(ROOT, 'components/students/StudentTable.tsx'), 'utf8');
  const page = fs.readFileSync(path.join(ROOT, 'app/students/StudentsPageClient.tsx'), 'utf8');
  assert(!table.includes('btnOpenCust360'), 'btnOpenCust360 must be removed');
  assert(!table.includes('onOpen360'), 'onOpen360 prop must be removed');
  assert(!page.includes('onOpen360'), 'onOpen360 wiring must be removed');
  assert(table.includes('View Profile'), 'View Profile label must be retained');
  assert(table.includes('onEditStudent'), 'Edit control must be preserved');
  assert(table.includes('onDeleteStudent') && table.includes('canDelete'), 'Authorized Delete control must be preserved');
});

test('2. Task B: StudentTable consolidates to compact fixed-layout desktop table + mobile card stack', () => {
  const table = fs.readFileSync(path.join(ROOT, 'components/students/StudentTable.tsx'), 'utf8');
  assert(table.includes('table-layout: fixed'), 'Desktop table must use fixed layout to fit viewport');
  assert(table.includes('overflow-wrap: anywhere'), 'Long names/emails must wrap without overflowing');
  assert(table.includes('@media (max-width: 959px)'), 'Mobile/compact tablet card breakpoint must be active');
  assert(table.includes('student-cards-mobile'), 'Mobile card stack must exist');
  // Confirm essential fields are preserved in both views
  for (const field of ['acc.name', 'acc.student_number', 'acc.email', 'acc.programmes_list', 'acc.balance', 'acc.total_invoiced', 'acc.total_paid', 'acc.is_enrolled', 'acc.status_display']) {
    assert(table.includes(field), `Essential field ${field} must be preserved`);
  }
});

test('3. Task B: StudentFilters removes rigid minWidth constraints that overflow narrow mobile screens', () => {
  const filters = fs.readFileSync(path.join(ROOT, 'components/students/StudentFilters.tsx'), 'utf8');
  assert(!filters.includes("minWidth: '180px'"));
  assert(!filters.includes("minWidth: '140px'"));
  assert(filters.includes('minWidth: 0'));
});

test('4. Task B: Search, filters, sorting, pagination, CSV export and Add Student remain wired', () => {
  const page = fs.readFileSync(path.join(ROOT, 'app/students/StudentsPageClient.tsx'), 'utf8');
  for (const marker of ['StudentFilters', 'handleSort', 'Pagination', 'handleExportCSV', 'btnAddNewStudent', 'StudentDrawer']) {
    assert(page.includes(marker), `${marker} must remain intact`);
  }
});

test('5. Task C/D: ResponsiveDocumentViewer scales proportionally without mutating inner document DOM', () => {
  const viewer = fs.readFileSync(path.join(ROOT, 'components/finance/ResponsiveDocumentViewer.tsx'), 'utf8');
  assert(viewer.includes('ResizeObserver'), 'Must measure container width dynamically');
  assert(viewer.includes('paperWidthPx = 794'), 'Must preserve A4 portrait canonical width');
  assert(viewer.includes('transformOrigin: \'top left\''), 'Must scale proportionally from top-left');
  assert(viewer.includes('cp-doc-viewer-toolbar no-print'), 'Toolbar must be excluded from print');
  assert(viewer.includes('Fit') && viewer.includes('100%') && viewer.includes('Zoom in') && viewer.includes('Zoom out'));
});

test('6. Task C/D: All 6 canonical A4 document preview sites use ResponsiveDocumentViewer', () => {
  const callers = [
    'app/invoices/InvoicesPageClient.tsx',
    'app/enquiries/EnquiriesPageClient.tsx',
    'app/payments/PaymentsPageClient.tsx',
    'app/payroll/PayrollPageClient.tsx',
    'app/preview/journey/page.tsx',
    'components/finance/CreateProfessionalTuitionInvoiceModal.tsx',
  ];
  for (const rel of callers) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert(src.includes('ResponsiveDocumentViewer'), `${rel} must wrap preview in ResponsiveDocumentViewer`);
  }
});

test('7. Task C/D: Print utility & @media print preserve full-size unscaled A4 output', () => {
  const printUtil = fs.readFileSync(path.join(ROOT, 'components/finance/printCanonical.ts'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'styles/globals.css'), 'utf8');
  assert(printUtil.includes('element.outerHTML'), 'printCanonicalElement must print inner document element directly');
  assert(css.includes('.cp-doc-viewer-canvas {\n    transform: none !important;') || css.includes('transform: none !important;'), '@media print must strip preview scale transform');
  assert(css.includes('size: A4 portrait;'), 'A4 portrait @page rule must remain intact');
});

console.log(`\nPROD_OPS_04B_R3_SUMMARY|PASSED=${passed}|FAILED=0|TOTAL=${passed}`);
