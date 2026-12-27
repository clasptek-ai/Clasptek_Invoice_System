'use strict';

/**
 * FR-11A-AUTH-R2 Focused Regression Suite
 * Verifies actual rendered output of ShellLayout, Header, and Sidebar:
 *  - /reset-password and /reset-password/* render standalone (no Sidebar/Header/search/role badge)
 *  - Unauthenticated (user=null, role=null) Header & Sidebar render ZERO fabricated STAFF/Staff/User labels
 *  - Unresolved role (user!=null, role=null) renders ZERO fabricated STAFF/Staff badge
 *  - Authenticated STAFF renders STAFF/Staff accurately
 *  - Authenticated SUPER_ADMIN renders SUPER ADMIN/Super Admin accurately
 *  - Protected route (/dashboard) still renders inside AppLayout
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const React = require('react');
const ReactDOMServer = require('react-dom/server');

const ROOT = path.resolve(__dirname, '..');

function loadTsx(relPath, mocks) {
  const full = path.join(ROOT, relPath);
  const src = fs.readFileSync(full, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: full,
  }).outputText;
  const mod = { exports: {} };
  const fakeRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id];
    if (id.startsWith('./')) {
      const target = path.join(path.dirname(full), id);
      if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id];
      return { __stub: target };
    }
    return require(id);
  };
  new Function('require', 'module', 'exports', transpiled)(fakeRequire, mod, mod.exports);
  return mod.exports;
}

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

console.log('\n=== FR-11A-AUTH-R2 Recovery Layout & Role-Fallback Regression Suite ===');

const makeShell = (pathname) =>
  loadTsx('components/layout/ShellLayout.tsx', {
    'next/navigation': { usePathname: () => pathname },
    './AppLayout': {
      AppLayout: ({ children }) => React.createElement('div', { 'data-testid': 'app-layout' }, children),
    },
  }).ShellLayout;

test('01_ResetPasswordRendersStandalone', () => {
  const Shell = makeShell('/reset-password');
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(Shell, null, React.createElement('main', null, 'RECOVERY')));
  assert(html.includes('RECOVERY'));
  assert(!html.includes('app-layout'), '/reset-password must NOT render inside AppLayout');
});

test('02_NestedResetPasswordRendersStandalone', () => {
  const Shell = makeShell('/reset-password/confirm');
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(Shell, null, React.createElement('main', null, 'RECOVERY_NESTED')));
  assert(html.includes('RECOVERY_NESTED'));
  assert(!html.includes('app-layout'), '/reset-password/* must NOT render inside AppLayout');
});

test('03_LoginApplyMeetStandaloneAndDashboardProtected', () => {
  for (const p of ['/login', '/apply', '/apply/success', '/meet/abc']) {
    const Shell = makeShell(p);
    const html = ReactDOMServer.renderToStaticMarkup(React.createElement(Shell, null, 'PUB'));
    assert(!html.includes('app-layout'), `${p} must stay standalone`);
  }
  const DashShell = makeShell('/dashboard');
  const dashHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(DashShell, null, 'DASH'));
  assert(dashHtml.includes('app-layout'), '/dashboard must remain inside AppLayout');
});

const makeHeader = (authState) =>
  loadTsx('components/layout/Header.tsx', {
    'next/navigation': {
      usePathname: () => '/dashboard',
      useRouter: () => ({ push: () => {} }),
    },
    '@/lib/auth/context': { useAuth: () => ({ signOut: async () => {}, ...authState }) },
    '@/lib/config/navigation': { findActiveNavItem: () => null },
  }).Header;

test('04_UnauthenticatedHeaderShowsNoStaffOrUserFallback', () => {
  const Header = makeHeader({ user: null, role: null });
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(Header, { onOpenMobileSidebar: () => {} }));
  assert(!html.includes('STAFF'), 'Unauthenticated Header must never display STAFF');
  assert(!html.includes('cp-role-tag'), 'Unauthenticated Header must omit role tag');
  assert(!html.includes('header-signout-btn'), 'Unauthenticated Header must omit sign-out button');
});

test('05_UnresolvedRoleHeaderShowsNoStaffFallback', () => {
  const Header = makeHeader({ user: { full_name: 'Pending User', email: 'p@test.local' }, role: null });
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(Header, { onOpenMobileSidebar: () => {} }));
  assert(!html.includes('STAFF'), 'Unresolved role must never display STAFF');
  assert(!html.includes('cp-role-tag'), 'Unresolved role must omit role tag');
});

test('06_AuthenticatedStaffAndSuperAdminHeaderPreserveRoles', () => {
  const StaffHeader = makeHeader({ user: { full_name: 'Ada Staff', email: 'ada@test.local' }, role: 'Staff' });
  const staffHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(StaffHeader, { onOpenMobileSidebar: () => {} }));
  assert(staffHtml.includes('STAFF') && staffHtml.includes('Ada Staff'));

  const SaHeader = makeHeader({ user: { full_name: 'Staging Admin', email: 'admin@test.local' }, role: 'Super Admin' });
  const saHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(SaHeader, { onOpenMobileSidebar: () => {} }));
  assert(saHtml.includes('SUPER ADMIN') && saHtml.includes('Staging Admin'));
});

const makeSidebar = (authState) =>
  loadTsx('components/layout/Sidebar.tsx', {
    'next/link': { __esModule: true, default: ({ children, href }) => React.createElement('a', { href }, children) },
    'next/image': { __esModule: true, default: (props) => React.createElement('img', { alt: props.alt }) },
    'next/navigation': {
      usePathname: () => '/dashboard',
      useRouter: () => ({ push: () => {} }),
    },
    '@/lib/auth/context': { useAuth: () => ({ signOut: async () => {}, ...authState }) },
    '@/lib/config/navigation': { getNavigationForRole: () => [] },
    '@/lib/utils/cn': { cn: (...xs) => xs.filter(Boolean).join(' ') },
    '@/lib/supabase/health': {
      INITIAL_DIAGNOSTIC_STATE: { dotClass: 'err', statusLabel: 'AUTH REQUIRED' },
      runDatabaseHealthProbe: async () => ({ dotClass: 'err', statusLabel: 'AUTH REQUIRED' }),
    },
    './Navigation': {
      NavSection: () => null,
      NavSvgIcon: () => null,
    },
    './SupabaseDiagnosticModal': { SupabaseDiagnosticModal: () => null },
  }).Sidebar;

test('07_UnauthenticatedSidebarShowsNoStaffOrUserCard', () => {
  const Sidebar = makeSidebar({ user: null, role: null });
  const html = ReactDOMServer.renderToStaticMarkup(
    React.createElement(Sidebar, { isCollapsed: false, isMobileOpen: false, onToggleCollapse: () => {}, onCloseMobile: () => {} })
  );
  assert(!html.includes('cp-user-card'), 'Unauthenticated Sidebar must omit user card');
  assert(!html.includes('cp-user-role'), 'Unauthenticated Sidebar must omit role label');
  assert(!html.includes('>Staff<'), 'Unauthenticated Sidebar must never fabricate Staff');
});

test('08_UnresolvedRoleSidebarOmitsUserRoleCard', () => {
  const Sidebar = makeSidebar({ user: { full_name: 'Pending', email: 'p@test.local' }, role: null });
  const html = ReactDOMServer.renderToStaticMarkup(
    React.createElement(Sidebar, { isCollapsed: false, isMobileOpen: false, onToggleCollapse: () => {}, onCloseMobile: () => {} })
  );
  assert(!html.includes('cp-user-card'), 'Unresolved role Sidebar must omit user card');
  assert(!html.includes('>Staff<'), 'Unresolved role must never fabricate Staff');
});

test('09_AuthenticatedStaffAndSuperAdminSidebarPreserveRoles', () => {
  const StaffSidebar = makeSidebar({ user: { full_name: 'Ada Staff', email: 'ada@test.local' }, role: 'Staff' });
  const staffHtml = ReactDOMServer.renderToStaticMarkup(
    React.createElement(StaffSidebar, { isCollapsed: false, isMobileOpen: false, onToggleCollapse: () => {}, onCloseMobile: () => {} })
  );
  assert(staffHtml.includes('cp-user-role') && staffHtml.includes('>Staff<') && staffHtml.includes('Ada Staff'));

  const SaSidebar = makeSidebar({ user: { full_name: 'Staging Admin', email: 'admin@test.local' }, role: 'Super Admin' });
  const saHtml = ReactDOMServer.renderToStaticMarkup(
    React.createElement(SaSidebar, { isCollapsed: false, isMobileOpen: false, onToggleCollapse: () => {}, onCloseMobile: () => {} })
  );
  assert(saHtml.includes('Super Admin') && saHtml.includes('Staging Admin'));
});

console.log(`\nFR11A_AUTH_UI_SUMMARY|PASSED=${passed}|FAILED=${failed}`);
if (failed > 0) process.exit(1);
