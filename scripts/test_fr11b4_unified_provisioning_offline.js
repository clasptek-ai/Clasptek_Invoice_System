'use strict';

/**
 * scripts/test_fr11b4_unified_provisioning_offline.js
 * Offline verification suite for FR-11B.4:
 * - Invitation token cryptography & fragment transport
 * - Canonical provisioning fingerprint stability
 * - Migration SQL security invariants
 * - API route & AuthGate UI contracts
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');

function loadTsModule(relPath) {
  const fullPath = path.join(ROOT, relPath);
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
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', transpiled);
  fn(require, mod, mod.exports, fullPath, path.dirname(fullPath));
  return mod.exports;
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

const tokenHelper = loadTsModule('lib/admin/invitation-token.ts');

test('1. generateInvitationAcceptanceToken produces 256-bit CSPRNG token and SHA-256 hex digest', () => {
  const t1 = tokenHelper.generateInvitationAcceptanceToken();
  const t2 = tokenHelper.generateInvitationAcceptanceToken();
  assert(t1.rawToken.length >= 40, 'rawToken length must be >= 40');
  assert(/^[0-9a-f]{64}$/.test(t1.tokenHash), 'tokenHash must be 64-char lowercase hex');
  assert.notStrictEqual(t1.rawToken, t2.rawToken, 'tokens must be unique');
  assert.notStrictEqual(t1.tokenHash, t2.tokenHash, 'hashes must be unique');
  assert.strictEqual(
    t1.tokenHash,
    crypto.createHash('sha256').update(t1.rawToken, 'utf8').digest('hex').toLowerCase()
  );
  assert(new Date(t1.expiresAtIso).getTime() > Date.now(), 'expiresAtIso must be in the future');
});

test('2. hashInvitationAcceptanceToken rejects empty or short tokens', () => {
  assert.throws(() => tokenHelper.hashInvitationAcceptanceToken(''), /INVALID_INVITATION_TOKEN/);
  assert.throws(() => tokenHelper.hashInvitationAcceptanceToken('short'), /INVALID_INVITATION_TOKEN/);
});

test('3. buildInvitationAcceptUrl places token strictly in URL fragment (#token=)', () => {
  const tok = tokenHelper.generateInvitationAcceptanceToken().rawToken;
  const urlStr = tokenHelper.buildInvitationAcceptUrl('https://preview.clasptek.org/', '11111111-1111-1111-1111-111111111111', tok);
  const parsed = new URL(urlStr);
  assert.strictEqual(parsed.pathname, '/accept-invite');
  assert.strictEqual(parsed.searchParams.get('tenant'), '11111111-1111-1111-1111-111111111111');
  assert.strictEqual(parsed.searchParams.get('token'), null, 'token MUST NOT be in query string');
  assert(parsed.hash.startsWith('#token='), 'token must be in URL fragment');
});

test('4. computeProvisioningFingerprint is deterministic and role/email normalized', () => {
  const f1 = tokenHelper.computeProvisioningFingerprint({
    tenantId: 't1',
    normalizedEmail: ' User@Clasptek.org ',
    role: 'facilitator',
    personnelId: 'p1',
  });
  const f2 = tokenHelper.computeProvisioningFingerprint({
    tenantId: 't1',
    normalizedEmail: 'user@clasptek.org',
    role: 'FACILITATOR',
    personnelId: 'p1',
  });
  const f3 = tokenHelper.computeProvisioningFingerprint({
    tenantId: 't1',
    normalizedEmail: 'user@clasptek.org',
    role: 'STUDENT',
    personnelId: null,
  });
  assert(/^[0-9a-f]{64}$/.test(f1));
  assert.strictEqual(f1, f2);
  assert.notStrictEqual(f1, f3);
});

const migPath = path.join(ROOT, 'migrations/20270101_fr11b4_unified_provisioning_and_invitation_acceptance.sql');
const migSql = fs.readFileSync(migPath, 'utf8');

test('5. Migration defines minimal _gov_auth_user_state helper restricted to definer role', () => {
  assert(migSql.includes('CREATE OR REPLACE FUNCTION public._gov_auth_user_state(p_user_id UUID)'));
  assert(migSql.includes('GRANT EXECUTE ON FUNCTION public._gov_auth_user_state(UUID)'));
  assert(migSql.includes('TO clasptek_governance_definer'));
  assert(!migSql.includes('u.encrypted_password'), 'must not expose password hashes');
});

test('6. Migration defines hashed RPC-only invitation_acceptance_tokens table', () => {
  assert(migSql.includes('CREATE TABLE IF NOT EXISTS public.invitation_acceptance_tokens'));
  assert(migSql.includes("token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$')"));
  assert(migSql.includes('REVOKE ALL ON TABLE public.invitation_acceptance_tokens'));
  assert(migSql.includes('FROM PUBLIC, anon, authenticated, service_role'));
  assert(migSql.includes('ENABLE ROW LEVEL SECURITY'));
});

test('7. Migration defines reserved action INVITATION_ACCEPTED_ACTIVATED & revokes temp CREATE', () => {
  assert(migSql.includes("'INVITATION_ACCEPTED_ACTIVATED'"));
  assert(migSql.includes('REVOKE CREATE ON SCHEMA public FROM clasptek_governance_definer;'));
  assert(migSql.includes("NOTIFY pgrst, 'reload schema';"));
});

test('8. Migration enforces STUDENT exemption and email_confirmed/banned/deleted checks in both RPCs', () => {
  assert(migSql.includes("IF v_mem.role <> 'STUDENT' THEN"));
  const emailConfMatches = migSql.match(/IF NOT v_auth\.email_confirmed THEN/g) || [];
  assert.strictEqual(emailConfMatches.length, 2, 'Both RPCs must enforce email_confirmed');
  const bannedMatches = migSql.match(/IF v_auth\.is_banned THEN/g) || [];
  assert.strictEqual(bannedMatches.length, 2, 'Both RPCs must enforce not banned');
  const deletedMatches = migSql.match(/IF v_auth\.is_deleted THEN/g) || [];
  assert.strictEqual(deletedMatches.length, 2, 'Both RPCs must enforce not deleted');
});

test('9. ShellLayout treats /accept-invite as standalone and AppLayout wraps shell in AuthGate', () => {
  const shell = fs.readFileSync(path.join(ROOT, 'components/layout/ShellLayout.tsx'), 'utf8');
  const appLayout = fs.readFileSync(path.join(ROOT, 'components/layout/AppLayout.tsx'), 'utf8');
  assert(shell.includes("pathname === '/accept-invite'"));
  assert(appLayout.includes('<AuthGate>'));
  assert(appLayout.includes('</AuthGate>'));
});

test('10. accept-invite page strips #token fragment from browser history immediately', () => {
  const page = fs.readFileSync(path.join(ROOT, 'app/accept-invite/page.tsx'), 'utf8');
  assert(page.includes('window.history.replaceState'));
  assert(page.includes("fetch('/api/auth/accept-invite'"));
});

test('11. AuthGate covers all 6 non-authorized states and contains no STAFF fallback', () => {
  const gate = fs.readFileSync(path.join(ROOT, 'components/layout/AuthGate.tsx'), 'utf8');
  for (const state of [
    'invitation_pending',
    'activation_pending',
    'suspended',
    'no_membership',
    'ambiguous_tenant',
    'verification_error',
  ]) {
    assert(gate.includes(state), `AuthGate missing state: ${state}`);
  }
  assert(!gate.includes("'STAFF'"), 'AuthGate must never default to STAFF');
  assert(gate.includes('Sign Out'));
});

test('12. PATCH /api/admin/users exposes activate-invited delegating to activateInvitedUserAccount', () => {
  const route = fs.readFileSync(path.join(ROOT, 'app/api/admin/users/route.ts'), 'utf8');
  assert(route.includes("case 'activate-invited':"));
  assert(route.includes('activateInvitedUserAccount('));
});

test('13. Migration metadata report (size & SHA-256)', () => {
  const buf = fs.readFileSync(migPath);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  console.log(`MIGRATION_BYTES=${buf.length}`);
  console.log(`MIGRATION_SHA256=${sha}`);
  assert(buf.length > 5000);
});

console.log(`\nALL FR-11B.4 OFFLINE CHECKS PASSED: ${passed}/${passed}`);
