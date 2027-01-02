'use strict';

/**
 * scripts/test_prod_ops_04b_r1_regressions.js
 * Executable regressions for PROD-OPS-04B-R1 (MOB-002-R retained on release branch).
 * NOTE: FAC-002 (follow_up_recommendations write-path fix) is intentionally excluded
 * from clasptek/release-mobile-interface-v1 and remains tracked on clasptek/hotfix-mobile-scroll-integrity.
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

test('1. MOB-002-R: Mobile @media uses 100dvh, overflow:visible on .cp-card, and StudentDrawer 100dvh', () => {
  const css = fs.readFileSync(path.join(ROOT, 'styles/globals.css'), 'utf8');
  const drawer = fs.readFileSync(path.join(ROOT, 'components/students/StudentDrawer.tsx'), 'utf8');
  assert(css.includes('height: 100dvh !important;'));
  assert(css.includes('overflow: visible;'));
  assert(css.includes('touch-action: pan-y;'));
  assert(drawer.includes("maxHeight: 'calc(100dvh - 24px)'"));
});

test('2. PROD-OPS-04C isolation: FAC-002 write-path change is excluded from release branch', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib/training/queries.ts'), 'utf8');
  assert(src.includes('followUpRecommendations: data.followUpRecommendations'), 'FAC-002 revert must be present on release branch');
});

console.log(`\nPROD_OPS_04B_R1_RELEASE_SUMMARY|PASSED=${passed}|FAILED=0|TOTAL=${passed}`);
