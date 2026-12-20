/**
 * Phase 2B.6.72 (AUTH-33) — M-REC Recording Security Offline/Static Verification Suite
 *
 * CLASSIFICATION: OFFLINE / STATIC VERIFICATION ONLY.
 * - Zero database connections, zero SQL execution against PostgreSQL/Supabase.
 * - Parses the M-REC migration SQL (after stripping comments), validates every
 *   statement against a strict grammar, simulates PostgreSQL 17.11 privilege &
 *   RLS policy state transitions starting from AUTH-31's confirmed live catalog
 *   baseline, verifies idempotency, enforces strict negative-scope isolation,
 *   and cross-checks legitimate service_role DML verbs against actual call sites
 *   in lib/meetings/recording-service.ts.
 * - Does NOT prove live runtime database behavior (which requires a separately
 *   authorized staging execution and verification phase).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const WORKTREE_ROOT = path.resolve(__dirname, '..');
const MIGRATION_FILENAME = '20261130_mrec_recording_security_hardening.sql';
const MIGRATION_PATH = path.join(WORKTREE_ROOT, 'migrations', MIGRATION_FILENAME);
const PRIOR_RECORDING_MIGRATION_PATH = path.join(
  WORKTREE_ROOT,
  'migrations',
  '20261010_meeting_recording_consent_audit.sql'
);
const RECORDING_SERVICE_PATH = path.join(WORKTREE_ROOT, 'lib', 'meetings', 'recording-service.ts');

// PostgreSQL 17.11 privilege universes (AUTH-29 / AUTH-31 confirmed live PG 17.11)
const PG17_ALL_TABLE_PRIVS = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
  'MAINTAIN',
];
const PG17_ALL_SEQ_PRIVS = ['USAGE', 'SELECT', 'UPDATE'];
const ALL_ROLES = ['PUBLIC', 'anon', 'authenticated', 'service_role', 'postgres'];

const MREC_TABLES = [
  'public.meeting_recording_processing_claims',
  'public.meeting_recording_consent_sessions',
  'public.meeting_recording_consents',
  'public.meeting_recording_consent_audit_log',
];
const MREC_SEQUENCE = 'public.meeting_recording_consent_audit_log_id_seq';

/**
 * Strip PostgreSQL line comments (--) and block comments (/* ... *\/) cleanly
 * while respecting single-quoted string literals and double-quoted identifiers.
 */
function stripSqlComments(sql) {
  let out = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (!inSingle && !inDouble && ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      out += ch;
      i++;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Split comment-stripped SQL into normalized executable statements.
 */
function parseStatements(sql) {
  const cleaned = stripSqlComments(sql);
  return cleaned
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/**
 * Build initial PostgreSQL 17.11 catalog state for M-REC objects directly from
 * AUTH-31 confirmed live staging evidence (CLASPTEK_STAGING / dwhjoiebzwnjdpcvcwvs).
 */
function createAuth31BaselineState() {
  const fullTableSet = () => new Set(PG17_ALL_TABLE_PRIVS);
  const auditPartialSet = () => new Set(['SELECT', 'INSERT', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']);
  const fullSeqSet = () => new Set(PG17_ALL_SEQ_PRIVS);

  return {
    tables: {
      'public.meeting_recording_processing_claims': {
        owner: 'postgres',
        rlsEnabled: true,
        rlsForced: false,
        columns: [
          'meeting_id',
          'tenant_id',
          'claim_token',
          'claimed_by',
          'claimed_at',
          'lease_expires_at',
          'created_at',
          'updated_at',
        ],
        policies: new Set(['processing_claims_tenant_isolation']),
        grants: {
          PUBLIC: new Set(),
          anon: fullTableSet(),
          authenticated: fullTableSet(),
          service_role: fullTableSet(),
          postgres: fullTableSet(),
        },
      },
      'public.meeting_recording_consent_sessions': {
        owner: 'postgres',
        rlsEnabled: true,
        rlsForced: false,
        columns: [
          'id',
          'tenant_id',
          'meeting_id',
          'requested_by',
          'status',
          'lock_acquired_at',
          'created_at',
          'updated_at',
        ],
        policies: new Set(['consent_sessions_tenant_isolation']),
        grants: {
          PUBLIC: new Set(),
          anon: fullTableSet(),
          authenticated: fullTableSet(),
          service_role: fullTableSet(),
          postgres: fullTableSet(),
        },
      },
      'public.meeting_recording_consents': {
        owner: 'postgres',
        rlsEnabled: true,
        rlsForced: false,
        columns: [
          'id',
          'session_id',
          'tenant_id',
          'meeting_id',
          'participant_id',
          'participant_name',
          'role',
          'status',
          'decided_at',
          'reason',
          'user_agent',
          'created_at',
          'updated_at',
        ],
        policies: new Set(['consents_tenant_isolation']),
        grants: {
          PUBLIC: new Set(),
          anon: fullTableSet(),
          authenticated: fullTableSet(),
          service_role: fullTableSet(),
          postgres: fullTableSet(),
        },
      },
      'public.meeting_recording_consent_audit_log': {
        owner: 'postgres',
        rlsEnabled: true,
        rlsForced: false,
        columns: [
          'id',
          'tenant_id',
          'meeting_id',
          'session_id',
          'action',
          'participant_id',
          'participant_role',
          'reason',
          'created_at',
        ],
        policies: new Set([
          'consent_audit_select_tenant_isolation',
          'consent_audit_insert_tenant_isolation',
        ]),
        grants: {
          PUBLIC: new Set(),
          anon: auditPartialSet(),
          authenticated: auditPartialSet(),
          service_role: fullTableSet(),
          postgres: fullTableSet(),
        },
      },
    },
    sequences: {
      'public.meeting_recording_consent_audit_log_id_seq': {
        owner: 'postgres',
        ownedBy: 'public.meeting_recording_consent_audit_log.id',
        grants: {
          PUBLIC: new Set(),
          anon: fullSeqSet(),
          authenticated: fullSeqSet(),
          service_role: fullSeqSet(),
          postgres: fullSeqSet(),
        },
      },
    },
  };
}

function parsePrivilegeList(rawPrivs, universe) {
  const norm = rawPrivs.trim().toUpperCase();
  if (norm === 'ALL' || norm === 'ALL PRIVILEGES') {
    return [...universe];
  }
  const items = norm.split(',').map((p) => p.trim()).filter(Boolean);
  for (const item of items) {
    if (!universe.includes(item)) {
      throw new Error(`Unsupported privilege "${item}" for universe [${universe.join(', ')}]`);
    }
  }
  return items;
}

function parseRoleList(rawRoles) {
  const roles = rawRoles.split(',').map((r) => r.trim()).filter(Boolean);
  return roles.map((r) => {
    const up = r.toUpperCase();
    if (up === 'PUBLIC') return 'PUBLIC';
    const lo = r.toLowerCase();
    if (!ALL_ROLES.includes(lo)) {
      throw new Error(`Unexpected role in migration statement: "${r}"`);
    }
    return lo;
  });
}

/**
 * Strictly parse and apply each M-REC SQL statement to the simulated PG17 state.
 * Any statement outside the allowed M-REC DDL grammar fails immediately.
 */
function applyMrecMigration(statements, state) {
  let inTx = false;
  let txCount = 0;
  const touchedTables = new Set();
  const touchedSequences = new Set();

  for (const stmt of statements) {
    if (/^BEGIN$/i.test(stmt)) {
      assert.strictEqual(inTx, false, 'Nested BEGIN detected');
      inTx = true;
      txCount++;
      continue;
    }
    if (/^COMMIT$/i.test(stmt)) {
      assert.strictEqual(inTx, true, 'COMMIT without matching BEGIN');
      inTx = false;
      continue;
    }

    assert.strictEqual(inTx, true, `Statement executed outside BEGIN/COMMIT transaction: ${stmt}`);

    // 1. ALTER TABLE <tbl> ENABLE ROW LEVEL SECURITY
    let m = stmt.match(/^ALTER TABLE (public\.[a-z0-9_]+) ENABLE ROW LEVEL SECURITY$/i);
    if (m) {
      const tbl = m[1].toLowerCase();
      assert(state.tables[tbl], `ALTER TABLE targets out-of-scope table: ${tbl}`);
      state.tables[tbl].rlsEnabled = true;
      touchedTables.add(tbl);
      continue;
    }

    // 2. DROP POLICY IF EXISTS "<pol>" ON <tbl>
    m = stmt.match(/^DROP POLICY IF EXISTS "([a-z0-9_]+)" ON (public\.[a-z0-9_]+)$/i);
    if (m) {
      const pol = m[1];
      const tbl = m[2].toLowerCase();
      assert(state.tables[tbl], `DROP POLICY targets out-of-scope table: ${tbl}`);
      state.tables[tbl].policies.delete(pol);
      touchedTables.add(tbl);
      continue;
    }

    // 3. REVOKE <privs> ON [TABLE] <tbl> FROM <roles>
    m = stmt.match(/^REVOKE (.+?) ON (?:TABLE )?(public\.[a-z0-9_]+) FROM (.+)$/i);
    if (m && !/^REVOKE .+? ON SEQUENCE /i.test(stmt)) {
      const privs = parsePrivilegeList(m[1], PG17_ALL_TABLE_PRIVS);
      const tbl = m[2].toLowerCase();
      const roles = parseRoleList(m[3]);
      assert(state.tables[tbl], `REVOKE TABLE targets out-of-scope table: ${tbl}`);
      for (const role of roles) {
        assert.notStrictEqual(role, 'postgres', 'Migration must not revoke owner postgres privileges');
        for (const p of privs) state.tables[tbl].grants[role].delete(p);
      }
      touchedTables.add(tbl);
      continue;
    }

    // 4. GRANT <privs> ON [TABLE] <tbl> TO <roles>
    m = stmt.match(/^GRANT (.+?) ON (?:TABLE )?(public\.[a-z0-9_]+) TO (.+)$/i);
    if (m && !/^GRANT .+? ON SEQUENCE /i.test(stmt)) {
      const privs = parsePrivilegeList(m[1], PG17_ALL_TABLE_PRIVS);
      const tbl = m[2].toLowerCase();
      const roles = parseRoleList(m[3]);
      assert(state.tables[tbl], `GRANT TABLE targets out-of-scope table: ${tbl}`);
      for (const role of roles) {
        for (const p of privs) state.tables[tbl].grants[role].add(p);
      }
      touchedTables.add(tbl);
      continue;
    }

    // 5. REVOKE <privs> ON SEQUENCE <seq> FROM <roles>
    m = stmt.match(/^REVOKE (.+?) ON SEQUENCE (public\.[a-z0-9_]+) FROM (.+)$/i);
    if (m) {
      const privs = parsePrivilegeList(m[1], PG17_ALL_SEQ_PRIVS);
      const seq = m[2].toLowerCase();
      const roles = parseRoleList(m[3]);
      assert(state.sequences[seq], `REVOKE SEQUENCE targets out-of-scope sequence: ${seq}`);
      for (const role of roles) {
        assert.notStrictEqual(role, 'postgres', 'Migration must not revoke owner postgres sequence privileges');
        for (const p of privs) state.sequences[seq].grants[role].delete(p);
      }
      touchedSequences.add(seq);
      continue;
    }

    // 6. GRANT <privs> ON SEQUENCE <seq> TO <roles>
    m = stmt.match(/^GRANT (.+?) ON SEQUENCE (public\.[a-z0-9_]+) TO (.+)$/i);
    if (m) {
      const privs = parsePrivilegeList(m[1], PG17_ALL_SEQ_PRIVS);
      const seq = m[2].toLowerCase();
      const roles = parseRoleList(m[3]);
      assert(state.sequences[seq], `GRANT SEQUENCE targets out-of-scope sequence: ${seq}`);
      for (const role of roles) {
        for (const p of privs) state.sequences[seq].grants[role].add(p);
      }
      touchedSequences.add(seq);
      continue;
    }

    throw new Error(`Disallowed or unrecognized SQL statement in M-REC migration: ${stmt}`);
  }

  assert.strictEqual(inTx, false, 'Unclosed BEGIN transaction (missing COMMIT)');
  assert.strictEqual(txCount, 1, 'Expected exactly one BEGIN/COMMIT transaction block');

  return { touchedTables, touchedSequences };
}

function serializeState(state) {
  return JSON.stringify(state, (_k, v) => (v instanceof Set ? Array.from(v).sort() : v));
}

// ============================================================================
// TEST RUNNER
// ============================================================================

const results = [];
function runTest(id, name, fn) {
  try {
    fn();
    results.push({ id, name, passed: true });
    console.log(`  [PASS] ${id}: ${name}`);
  } catch (err) {
    results.push({ id, name, passed: false, error: err.message });
    console.error(`  [FAIL] ${id}: ${name} -> ${err.message}`);
  }
}

console.log('=== Phase 2B.6.72 (AUTH-33) M-REC Offline/Static Verification Suite ===');
console.log('(OFFLINE/STATIC ONLY — zero database connections; does NOT prove live DB behavior)\n');

assert(fs.existsSync(MIGRATION_PATH), `Migration file missing: ${MIGRATION_PATH}`);
const rawSql = fs.readFileSync(MIGRATION_PATH, 'utf8');
const strippedSql = stripSqlComments(rawSql);
const statements = parseStatements(rawSql);

const finalState = createAuth31BaselineState();
let appliedMeta;

runTest('MREC-01', 'Migration filename follows YYYYMMDD convention, matches verbatim SHA-256 provenance, and respects dependency ordering', () => {
  const crypto = require('crypto');
  assert.match(MIGRATION_FILENAME, /^\d{8}_[a-z0-9_]+\.sql$/);
  const actualSha256 = crypto.createHash('sha256').update(fs.readFileSync(MIGRATION_PATH)).digest('hex');
  assert.strictEqual(
    actualSha256,
    'a1b5577e6023db8511a532a8f680eed8d92bd09934da022c82134817f42ed58b',
    'Restored M-REC migration must match verbatim AUTH-25 SHA-256 provenance checksum'
  );
  assert(
    MIGRATION_FILENAME > '20261010_meeting_recording_consent_audit.sql',
    'M-REC must sort after its prerequisite 20261010_meeting_recording_consent_audit.sql'
  );
  assert(
    MIGRATION_FILENAME > '20261102_atomic_last_super_admin.sql',
    'Migration filename must sort after 20261102_atomic_last_super_admin.sql'
  );
  assert(
    MIGRATION_FILENAME < '20261202_auth47_wave2b3b_governance_rpc_option_b.sql',
    'M-REC must sort prior to December 2026 AUTH-47 governance/ACL migrations'
  );
});

runTest('MREC-02', 'Strict grammar parse and single atomic BEGIN/COMMIT transaction succeed on AUTH-31 baseline', () => {
  assert(statements.length >= 16, `Expected at least 16 SQL statements, found ${statements.length}`);
  assert.strictEqual(statements[0].toUpperCase(), 'BEGIN');
  assert.strictEqual(statements[statements.length - 1].toUpperCase(), 'COMMIT');
  appliedMeta = applyMrecMigration(statements, finalState);
});

runTest('MREC-03', 'All 4 M-REC target tables and the exact audit sequence are explicitly addressed', () => {
  for (const tbl of MREC_TABLES) {
    assert(appliedMeta.touchedTables.has(tbl), `Target table not addressed: ${tbl}`);
    assert.strictEqual(finalState.tables[tbl].rlsEnabled, true, `RLS must remain enabled on ${tbl}`);
    assert.strictEqual(finalState.tables[tbl].owner, 'postgres', `Owner postgres preserved on ${tbl}`);
  }
  assert(appliedMeta.touchedSequences.has(MREC_SEQUENCE), `Target sequence not addressed: ${MREC_SEQUENCE}`);
  assert.strictEqual(finalState.sequences[MREC_SEQUENCE].owner, 'postgres');
});

runTest('MREC-04', 'All 5 confirmed live tenant-wide authenticated policies are dropped with zero replacements for client roles', () => {
  for (const tbl of MREC_TABLES) {
    assert.strictEqual(
      finalState.tables[tbl].policies.size,
      0,
      `Residual policies remain on ${tbl}: ${Array.from(finalState.tables[tbl].policies).join(', ')}`
    );
  }
  assert(!/\bCREATE\s+POLICY\b/i.test(strippedSql), 'M-REC must not introduce new client policies');
});

runTest('MREC-05', 'PUBLIC holds zero table and zero sequence privileges across all 5 M-REC objects', () => {
  for (const tbl of MREC_TABLES) {
    assert.strictEqual(
      finalState.tables[tbl].grants.PUBLIC.size,
      0,
      `PUBLIC retains privileges on ${tbl}: ${Array.from(finalState.tables[tbl].grants.PUBLIC)}`
    );
  }
  assert.strictEqual(finalState.sequences[MREC_SEQUENCE].grants.PUBLIC.size, 0);
});

runTest('MREC-06', 'anon holds zero table privileges (incl. TRUNCATE & PG17 MAINTAIN) and zero sequence privileges', () => {
  for (const tbl of MREC_TABLES) {
    for (const priv of PG17_ALL_TABLE_PRIVS) {
      assert(
        !finalState.tables[tbl].grants.anon.has(priv),
        `anon must not retain ${priv} on ${tbl}`
      );
    }
  }
  for (const sp of PG17_ALL_SEQ_PRIVS) {
    assert(
      !finalState.sequences[MREC_SEQUENCE].grants.anon.has(sp),
      `anon must not retain sequence ${sp}`
    );
  }
});

runTest('MREC-07', 'authenticated holds zero table privileges (incl. TRUNCATE & PG17 MAINTAIN) and zero sequence privileges', () => {
  for (const tbl of MREC_TABLES) {
    for (const priv of PG17_ALL_TABLE_PRIVS) {
      assert(
        !finalState.tables[tbl].grants.authenticated.has(priv),
        `authenticated must not retain ${priv} on ${tbl}`
      );
    }
  }
  for (const sp of PG17_ALL_SEQ_PRIVS) {
    assert(
      !finalState.sequences[MREC_SEQUENCE].grants.authenticated.has(sp),
      `authenticated must not retain sequence ${sp}`
    );
  }
});

runTest('MREC-08', 'claim_token on public.meeting_recording_processing_claims is confirmed in DDL and unreachable by PUBLIC/anon/authenticated', () => {
  const priorSql = fs.readFileSync(PRIOR_RECORDING_MIGRATION_PATH, 'utf8');
  assert(
    /CREATE TABLE IF NOT EXISTS public\.meeting_recording_processing_claims[\s\S]*?\bclaim_token\b/i.test(priorSql),
    'Expected claim_token column in 20261010_meeting_recording_consent_audit.sql'
  );
  const claims = finalState.tables['public.meeting_recording_processing_claims'];
  assert(claims.columns.includes('claim_token'));
  assert.strictEqual(claims.policies.size, 0);
  for (const role of ['PUBLIC', 'anon', 'authenticated']) {
    assert.strictEqual(claims.grants[role].size, 0, `${role} retains privilege on processing_claims`);
  }
});

runTest('MREC-09', 'Audit log enforces strict immutability: UPDATE, DELETE, TRUNCATE, MAINTAIN revoked from ALL runtime roles incl. service_role', () => {
  const audit = finalState.tables['public.meeting_recording_consent_audit_log'];
  for (const role of ['PUBLIC', 'anon', 'authenticated']) {
    assert.strictEqual(audit.grants[role].size, 0, `${role} must have zero privileges on audit log`);
  }
  // service_role is strictly append-only (SELECT, INSERT only)
  const svcPrivs = Array.from(audit.grants.service_role).sort();
  assert.deepStrictEqual(svcPrivs, ['INSERT', 'SELECT']);
  for (const forbidden of ['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) {
    assert(!audit.grants.service_role.has(forbidden), `service_role must not hold ${forbidden} on audit log`);
  }
});

runTest('MREC-10', 'Audit sequence preserves legitimate nextval/currval (USAGE, SELECT) for service_role and blocks setval (UPDATE)', () => {
  const priorSql = fs.readFileSync(PRIOR_RECORDING_MIGRATION_PATH, 'utf8');
  assert(
    /CREATE TABLE IF NOT EXISTS public\.meeting_recording_consent_audit_log[\s\S]*?id\s+BIGSERIAL\s+PRIMARY\s+KEY/i.test(priorSql),
    'Expected id BIGSERIAL PRIMARY KEY owning meeting_recording_consent_audit_log_id_seq'
  );
  const seq = finalState.sequences[MREC_SEQUENCE];
  assert.deepStrictEqual(Array.from(seq.grants.service_role).sort(), ['SELECT', 'USAGE']);
  assert(!seq.grants.service_role.has('UPDATE'), 'service_role should not hold UPDATE (setval) on audit sequence');
  assert.deepStrictEqual(Array.from(seq.grants.postgres).sort(), ['SELECT', 'UPDATE', 'USAGE']);
});

runTest('MREC-11', 'Minimum required service_role DML privileges preserved on all 4 tables; unused TRUNCATE/MAINTAIN/TRIGGER/REFERENCES removed', () => {
  assert.deepStrictEqual(
    Array.from(finalState.tables['public.meeting_recording_processing_claims'].grants.service_role).sort(),
    ['DELETE', 'INSERT', 'SELECT', 'UPDATE']
  );
  assert.deepStrictEqual(
    Array.from(finalState.tables['public.meeting_recording_consent_sessions'].grants.service_role).sort(),
    ['INSERT', 'SELECT', 'UPDATE']
  );
  assert.deepStrictEqual(
    Array.from(finalState.tables['public.meeting_recording_consents'].grants.service_role).sort(),
    ['INSERT', 'SELECT', 'UPDATE']
  );
  assert.deepStrictEqual(
    Array.from(finalState.tables['public.meeting_recording_consent_audit_log'].grants.service_role).sort(),
    ['INSERT', 'SELECT']
  );
  for (const tbl of MREC_TABLES) {
    for (const unused of ['TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) {
      assert(
        !finalState.tables[tbl].grants.service_role.has(unused),
        `service_role should not retain unused ${unused} on ${tbl}`
      );
    }
    assert.deepStrictEqual(
      Array.from(finalState.tables[tbl].grants.postgres).sort(),
      [...PG17_ALL_TABLE_PRIVS].sort()
    );
  }
});

runTest('MREC-12', 'Service-role compatibility cross-check: every DML verb in lib/meetings/recording-service.ts is permitted post-migration', () => {
  const src = fs.readFileSync(RECORDING_SERVICE_PATH, 'utf8');
  const lines = src.split(/\r?\n/);

  const observedVerbs = {
    'public.meeting_recording_processing_claims': new Set(),
    'public.meeting_recording_consent_sessions': new Set(),
    'public.meeting_recording_consents': new Set(),
    'public.meeting_recording_consent_audit_log': new Set(),
  };

  const verbMap = { select: 'SELECT', insert: 'INSERT', update: 'UPDATE', upsert: 'UPDATE', delete: 'DELETE' };
  let totalSites = 0;

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(
      /\.from\(\s*['"](meeting_recording_(?:processing_claims|consent_sessions|consents|consent_audit_log))['"]\s*\)/
    );
    if (!m) continue;
    totalSites++;
    const fullTbl = `public.${m[1]}`;
    const windowText = lines.slice(i, Math.min(lines.length, i + 4)).join(' ');
    const verbMatch = windowText.match(/\.(select|insert|update|upsert|delete)\s*\(/);
    assert(verbMatch, `Could not determine DML verb at recording-service.ts:${i + 1}`);
    const sqlVerb = verbMap[verbMatch[1]];
    observedVerbs[fullTbl].add(sqlVerb);
    if (verbMatch[1] === 'upsert') observedVerbs[fullTbl].add('INSERT');

    // Confirm nearest preceding client creation within the enclosing function is createSupabaseServiceClient (not createServerClient)
    let foundClient = null;
    for (let j = i; j >= 0; j--) {
      if (/createSupabaseServiceClient\s*\(/.test(lines[j])) {
        foundClient = 'service_role';
        break;
      }
      if (/createServerClient\s*\(/.test(lines[j])) {
        foundClient = 'authenticated';
        break;
      }
      if (/^(?:export\s+)?(?:async\s+)?function\s+/.test(lines[j])) {
        break;
      }
    }
    assert.strictEqual(
      foundClient,
      'service_role',
      `Recording table call at recording-service.ts:${i + 1} (${fullTbl}) must use createSupabaseServiceClient(), found ${foundClient}`
    );
  }

  assert(totalSites >= 21, `Expected at least 21 recording table sites in recording-service.ts, found ${totalSites}`);
  for (const [tbl, verbs] of Object.entries(observedVerbs)) {
    for (const v of verbs) {
      assert(
        finalState.tables[tbl].grants.service_role.has(v),
        `Post-migration service_role missing ${v} required by recording-service.ts on ${tbl}`
      );
    }
  }
});

runTest('MREC-13', 'Strict negative-scope check: zero modifications to non-M-REC tables, functions, policies, or default privileges', () => {
  const forbiddenPatterns = [
    { label: 'public.meetings', re: /\bpublic\.meetings\b/i },
    { label: 'meeting_guest_requests', re: /\bmeeting_guest_requests\b/i },
    { label: 'meeting_participants', re: /\bmeeting_participants\b/i },
    { label: 'meeting_attendance', re: /\bmeeting_attendance\b/i },
    { label: 'meeting_chat_messages', re: /\bmeeting_chat_messages\b/i },
    { label: 'meeting_recording_reconciliation_cursor', re: /\bmeeting_recording_reconciliation_cursor\b/i },
    { label: 'google_drive_connections', re: /\bgoogle_drive_connections\b/i },
    { label: 'oauth_states', re: /\boauth_states\b/i },
    { label: 'students', re: /\bstudents\b/i },
    { label: 'enquiries', re: /\benquiries\b/i },
    { label: 'personnel', re: /\bpersonnel\b/i },
    { label: 'cohorts', re: /\bcohorts\b/i },
    { label: 'training_sessions', re: /\btraining_sessions\b/i },
    { label: 'is_staff', re: /\bis_staff\b/i },
    { label: 'is_facilitator', re: /\bis_facilitator\b/i },
    { label: 'get_auth_*', re: /\bget_auth_/i },
    { label: 'ALTER DEFAULT PRIVILEGES', re: /\bALTER\s+DEFAULT\s+PRIVILEGES\b/i },
    { label: 'FUNCTION DDL/GRANT/REVOKE', re: /\b(CREATE|ALTER|DROP|GRANT|REVOKE)[^;]*\bFUNCTION\b/i },
    { label: 'TRIGGER DDL', re: /\bTRIGGER\b/i },
    { label: 'OWNER/ROLE mutation', re: /\b(OWNER\s+TO|ALTER\s+ROLE|CREATE\s+ROLE|SET\s+ROLE)\b/i },
    { label: 'DML row mutation', re: /\b(DELETE\s+FROM|TRUNCATE\s+TABLE|UPDATE\s+public\.|INSERT\s+INTO)\b/i },
  ];

  for (const { label, re } of forbiddenPatterns) {
    assert(!re.test(strippedSql), `Negative-scope violation: executable SQL references forbidden "${label}"`);
  }
});

runTest('MREC-14', 'Idempotency: re-applying migration statements produces byte-identical ACL and policy state', () => {
  const snapshotBeforeSecondRun = serializeState(finalState);
  applyMrecMigration(statements, finalState);
  const snapshotAfterSecondRun = serializeState(finalState);
  assert.strictEqual(snapshotAfterSecondRun, snapshotBeforeSecondRun, 'Migration is not idempotent');
});

runTest('MREC-15', 'Zero production project refs, secrets, JWTs, passwords, or connection strings present in migration', () => {
  const secretPatterns = [
    { label: 'production project ref', re: /logaawoigfxnisimfatf/i },
    { label: 'staging project ref', re: /dwhjoiebzwnjdpcvcwvs/i },
    { label: 'JWT token', re: /\beyJ[A-Za-z0-9_-]{10,}\./ },
    { label: 'connection string', re: /postgres(?:ql)?:\/\//i },
    { label: 'service key literal', re: /sb_secret_|SUPABASE_SERVICE_ROLE_KEY\s*=/i },
  ];
  for (const { label, re } of secretPatterns) {
    assert(!re.test(rawSql), `Migration contains forbidden ${label}`);
  }
});

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;

console.log(`\n=== SUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED ===`);
if (failed > 0) {
  process.exit(1);
}
