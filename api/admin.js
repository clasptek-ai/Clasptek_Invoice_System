/**
 * CLASPTEK ENTERPRISE PLATFORM — CONSOLIDATED ADMINISTRATIVE OPERATIONS
 * File: api/admin.js
 * 
 * Endpoints Dispatched:
 * 1. POST /api/admin/provision-user (action: 'provision-user')
 * 2. POST /api/admin/delete-personnel (action: 'delete-personnel')
 * 
 * STRICT SECURITY & INTEGRITY INVARIANTS:
 * - Requires caller Supabase JWT with active SUPER_ADMIN / FINANCE_MANAGER role
 * - Resolves authoritative tenant_id from PostgreSQL; never trusts browser-supplied tenant IDs
 * - Full transactional safety & rollback on downstream failures
 * - Preserves all status codes (200, 201, 400, 401, 403, 404, 409), error codes, and audit logs
 */

const https = require('https');
const crypto = require('crypto');
const {
  resolveSupabaseConfig,
  validateSupabaseUrlGuard
} = require('./_lib/google-oauth-config');

/**
 * AUTH-46D-02: Authoritative, fail-closed Supabase credential resolution
 * reusing the established project isolation guard (api/_lib/google-oauth-config.js).
 *
 * - Rejects production (logaawoigfxnisimfatf) in Preview/Staging/unverified environments.
 * - Rejects staging (dwhjoiebzwnjdpcvcwvs) in Production environment.
 * - Rejects missing/malformed URLs, conflicting URL aliases, and conflicting service keys.
 * - Never echoes credentials or secret keys in errors.
 */
function resolveCredentials() {
  const { supabaseUrl, secretKey, anonKey } = resolveSupabaseConfig();
  const validatedUrl = validateSupabaseUrlGuard(supabaseUrl, 'SUPABASE_URL');
  const trimmedKey = (secretKey || '').trim();
  const trimmedAnonKey = (anonKey || '').trim();

  if (!trimmedKey) {
    throw new Error(
      'SUPABASE_CONFIG_ERROR: Administrative service key is missing. ' +
      'Configure SUPABASE_SERVICE_ROLE_KEY or SUPABASE_SECRET_KEY in server environment.'
    );
  }

  return {
    secretKey: trimmedKey,
    anonKey: trimmedAnonKey,
    authApiKey: trimmedAnonKey || trimmedKey,
    supabaseUrl: validatedUrl.replace(/\/+$/, '')
  };
}

function resolveGuardedCredentialsOrRespond(res) {
  try {
    return resolveCredentials();
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : '';
    let errorCode = 'SUPABASE_CONFIG_ERROR';
    let safeMessage = 'Server configuration error: Supabase environment configuration is invalid or unavailable.';

    if (rawMsg.includes('SUPABASE_QUARANTINE_VIOLATION')) {
      errorCode = 'SUPABASE_QUARANTINE_VIOLATION';
      safeMessage = 'Server configuration error: Supabase project violates deployment environment isolation policy.';
    } else if (rawMsg.includes('SUPABASE_CONFIG_CONFLICT')) {
      errorCode = 'SUPABASE_CONFIG_CONFLICT';
      safeMessage = 'Server configuration error: Conflicting Supabase environment configuration detected.';
    }

    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: errorCode, message: safeMessage }));
    return null;
  }
}

let _testHttpsInterceptor = null;

function setTestHttpsInterceptor(fn) {
  _testHttpsInterceptor = fn;
}

function httpsRequest(url, options = {}, payload = null) {
  if (typeof _testHttpsInterceptor === 'function') {
    return Promise.resolve(_testHttpsInterceptor(url, options, payload));
  }
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const resolvedPayload = payload !== null ? payload : (options.body || null);
    const postData = resolvedPayload ? (typeof resolvedPayload === 'string' ? resolvedPayload : JSON.stringify(resolvedPayload)) : null;
    const reqHeaders = { ...(options.headers || {}) };
    if (postData && !reqHeaders['Content-Length']) {
      reqHeaders['Content-Length'] = Buffer.byteLength(postData);
    }
    if (postData && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }

    const req = https.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: options.method || 'GET',
      headers: reqHeaders
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch (_) { parsed = data; }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });

    req.on('error', reject);
    if (postData) req.write(postData);
    req.end();
  });
}

function isValidUuid(str) {
  if (typeof str !== 'string') return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str.trim());
}

const CANONICAL_DB_ROLES = new Set([
  'SUPER_ADMIN',
  'FINANCE_MANAGER',
  'FINANCE_STAFF',
  'FINANCE_VIEWER',
  'STAFF',
  'FACILITATOR',
  'STUDENT'
]);

function normalizeCanonicalDbRole(rawRole) {
  if (typeof rawRole !== 'string') return null;
  const norm = rawRole.trim().toUpperCase().replace(/\s+/g, '_');
  return CANONICAL_DB_ROLES.has(norm) ? norm : null;
}

/**
 * Constant-time UTF-8 string comparison (prevents timing side-channels on webhook secrets).
 */
function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * H10C / DEC-H10C-01 & M1 D6/D7:
 * Resolves caller membership strictly under the caller's validated authenticated JWT
 * (never service_role on public.tenant_memberships, never tenants?limit=1 fallback).
 * Enforces explicit tenant selection for multi-tenant callers and fails closed.
 */
async function resolveAuthenticatedCallerMembership({
  supabaseUrl,
  authApiKey,
  userToken,
  callerUserId,
  requestedTenantId,
  allowedRoles
}) {
  let memberRes;
  try {
    memberRes = await httpsRequest(
      `${supabaseUrl}/rest/v1/tenant_memberships?user_id=eq.${encodeURIComponent(callerUserId)}&status=eq.active&select=role,tenant_id,status`,
      {
        method: 'GET',
        headers: {
          'apikey': authApiKey,
          'Authorization': `Bearer ${userToken}`
        }
      }
    );
  } catch (err) {
    return {
      ok: false,
      statusCode: 503,
      code: 'MEMBERSHIP_LOOKUP_FAILED',
      error: 'Unable to verify organization membership at this time.'
    };
  }

  if (memberRes.status !== 200 || !Array.isArray(memberRes.body) || memberRes.body.length === 0) {
    return {
      ok: false,
      statusCode: 403,
      code: 'NO_ACTIVE_MEMBERSHIP',
      error: 'Forbidden: No active organization membership found for this account.'
    };
  }

  const activeMemberships = memberRes.body.filter(
    m => m && String(m.status || 'active').toLowerCase() === 'active' && isValidUuid(m.tenant_id)
  );
  if (activeMemberships.length === 0) {
    return {
      ok: false,
      statusCode: 403,
      code: 'NO_ACTIVE_MEMBERSHIP',
      error: 'Forbidden: No active organization membership found for this account.'
    };
  }

  const reqTenant =
    typeof requestedTenantId === 'string' && requestedTenantId.trim() ? requestedTenantId.trim() : null;

  let chosen = null;
  if (reqTenant) {
    if (!isValidUuid(reqTenant)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_TENANT_ID',
        error: 'Validation Error: x-tenant-id must be a valid UUID.'
      };
    }
    chosen = activeMemberships.find(m => String(m.tenant_id).trim() === reqTenant);
    if (!chosen) {
      return {
        ok: false,
        statusCode: 403,
        code: 'TENANT_MISMATCH',
        error: 'Forbidden: Caller is not an active member of the requested tenant.'
      };
    }
  } else if (activeMemberships.length === 1) {
    chosen = activeMemberships[0];
  } else {
    return {
      ok: false,
      statusCode: 400,
      code: 'TENANT_SELECTION_REQUIRED',
      error: 'Explicit x-tenant-id header is required for multi-tenant accounts.'
    };
  }

  const resolvedRole = normalizeCanonicalDbRole(chosen.role);
  if (!resolvedRole) {
    return {
      ok: false,
      statusCode: 403,
      code: 'INVALID_ROLE',
      error: 'Forbidden: Unrecognized organization role.'
    };
  }

  if (Array.isArray(allowedRoles) && allowedRoles.length > 0 && !allowedRoles.includes(resolvedRole)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_ROLE',
      error: 'Forbidden: Caller does not possess required administrative authorization.'
    };
  }

  return {
    ok: true,
    role: resolvedRole,
    tenantId: String(chosen.tenant_id).trim()
  };
}

function validatePasswordPolicy(password) {
  if (typeof password !== 'string' || password.length < 8) {
    return { valid: false, message: 'Password must be at least 8 characters long.' };
  }
  if (!/[A-Z]/.test(password)) {
    return { valid: false, message: 'Password must contain at least one uppercase letter.' };
  }
  if (!/[0-9]/.test(password)) {
    return { valid: false, message: 'Password must contain at least one number.' };
  }
  return { valid: true };
}

async function parseRequestBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      try { return JSON.parse(req.body); } catch (_) { return {}; }
    }
    return req.body || {};
  }
  return new Promise(resolve => {
    let raw = '';
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      try { resolve(JSON.parse(raw)); } catch (_) { resolve({}); }
    });
  });
}

async function allocateAuthoritativePersonnelId(supabaseUrl, secretKey, tenantId, employeeType, requestedId = null) {
  const prefix = employeeType === 'facilitator' ? 'FAC-' : 'EMP-';
  const expectedFormat = employeeType === 'facilitator' ? /^FAC-[0-9]{4}$/ : /^EMP-[0-9]{4}$/;

  const persRes = await httpsRequest(
    `${supabaseUrl}/rest/v1/personnel?tenant_id=eq.${tenantId}&select=employee_id`,
    { method: 'GET', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` } }
  );

  const idempRes = await httpsRequest(
    `${supabaseUrl}/rest/v1/idempotency_keys?tenant_id=eq.${tenantId}&resource_type=eq.personnel_id_sequence&select=resource_id`,
    { method: 'GET', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` } }
  );

  const consumedNumbers = new Set();

  if (Array.isArray(persRes.body)) {
    persRes.body.forEach(row => {
      const eid = String(row.employee_id || '').trim();
      if (eid.startsWith(prefix)) {
        const num = parseInt(eid.slice(prefix.length), 10);
        if (!isNaN(num)) consumedNumbers.add(num);
      }
    });
  }

  if (Array.isArray(idempRes.body)) {
    idempRes.body.forEach(row => {
      const rid = String(row.resource_id || '').trim();
      if (rid.startsWith(prefix)) {
        const num = parseInt(rid.slice(prefix.length), 10);
        if (!isNaN(num)) consumedNumbers.add(num);
      }
    });
  }

  let maxNum = employeeType === 'facilitator' ? 4 : 6;
  consumedNumbers.forEach(n => {
    if (n > maxNum) maxNum = n;
  });

  let candidateNum = maxNum + 1;
  if (requestedId && expectedFormat.test(requestedId)) {
    const reqNum = parseInt(requestedId.slice(prefix.length), 10);
    if (!consumedNumbers.has(reqNum) && reqNum >= candidateNum) {
      candidateNum = reqNum;
    }
  }

  const maxAttempts = 50;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    while (consumedNumbers.has(candidateNum)) {
      candidateNum++;
    }

    const candidateId = `${prefix}${String(candidateNum).padStart(4, '0')}`;
    const reservationKey = `idemp_pers_${tenantId}_${candidateId}`;

    const reserveRes = await httpsRequest(
      `${supabaseUrl}/rest/v1/idempotency_keys`,
      {
        method: 'POST',
        headers: {
          'apikey': secretKey,
          'Authorization': `Bearer ${secretKey}`,
          'Prefer': 'return=representation'
        }
      },
      {
        id: reservationKey,
        tenant_id: tenantId,
        idempotency_key: `allocated_personnel_id_${candidateId}`,
        resource_type: 'personnel_id_sequence',
        resource_id: candidateId
      }
    );

    if (reserveRes.status === 201) {
      const checkPersonnel = await httpsRequest(
        `${supabaseUrl}/rest/v1/personnel?tenant_id=eq.${tenantId}&employee_id=eq.${encodeURIComponent(candidateId)}&select=id`,
        { method: 'GET', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` } }
      );
      if (Array.isArray(checkPersonnel.body) && checkPersonnel.body.length === 0) {
        return candidateId;
      }
    }

    consumedNumbers.add(candidateNum);
    candidateNum++;
  }

  throw new Error(`Failed to allocate sequential ${prefix}#### after ${maxAttempts} attempts.`);
}

/**
 * -------------------------------------------------------------
 * ACTION 1: PROVISION USER
 * -------------------------------------------------------------
 */
async function handleProvisionUser(req, res, body) {
  const creds = resolveGuardedCredentialsOrRespond(res);
  if (!creds) return;
  const { secretKey, authApiKey, supabaseUrl } = creds;

  const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token || token.split('.').length !== 3) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Unauthorized: A valid Supabase access token is required.' }));
  }

  let callerUser = null;
  try {
    const userRes = await httpsRequest(
      `${supabaseUrl}/auth/v1/user`,
      { method: 'GET', headers: { 'apikey': authApiKey, 'Authorization': `Bearer ${token}` } }
    );
    if (userRes.status === 200 && userRes.body && userRes.body.id) {
      callerUser = userRes.body;
    }
  } catch (err) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Unauthorized: Failed to authenticate token.' }));
  }

  if (!callerUser) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Unauthorized: Token is expired or invalid.' }));
  }

  // Authoritative Role & Tenant Resolution via authenticated caller JWT (M1 D6/D7 + DEC-H10C-01)
  const requestedTenantId =
    req.headers['x-tenant-id'] || req.headers['X-Tenant-Id'] || body.tenantId || body.tenant_id || null;
  const callerAuth = await resolveAuthenticatedCallerMembership({
    supabaseUrl,
    authApiKey,
    userToken: token,
    callerUserId: callerUser.id,
    requestedTenantId,
    allowedRoles: ['SUPER_ADMIN']
  });

  if (!callerAuth.ok) {
    res.statusCode = callerAuth.statusCode;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: callerAuth.error, code: callerAuth.code }));
  }

  const callerRole = callerAuth.role;
  const authoritativeTenantId = callerAuth.tenantId;

  // Accept both API camelCase and legacy HTML snake_case payload keys
  const email = body.email;
  const password = body.password;
  const fullName = body.fullName || body.full_name;
  const firstName = body.firstName || body.first_name || null;
  const lastName = body.lastName || body.last_name || null;
  const role = body.role || body.user_role;
  const employeeType = body.employeeType || body.employee_type;
  const department = body.department;
  const jobTitle = body.jobTitle || body.job_title || body.designation;
  const rawEmploymentStatus = body.employmentStatus || body.employment_status || 'active';
  const rawCompensationType = body.compensationType || body.compensation_type;
  const basicPayRaw = body.basicPay !== undefined ? body.basicPay : (body.basic_pay !== undefined ? body.basic_pay : body.monthlySalary);
  const facilitatorRateRaw = body.facilitatorRate !== undefined ? body.facilitatorRate : (body.facilitator_rate !== undefined ? body.facilitator_rate : body.hourlyRate);
  const rateType = body.rateType || body.rate_type || null;
  const dateJoined = body.dateJoined || body.date_joined || new Date().toISOString().slice(0, 10);
  const bankName = body.bankName || body.bank_name || null;
  const accountName = body.accountName || body.account_name || null;
  const accountNumber = body.accountNumber || body.account_number || null;
  const notes = body.notes || null;
  const phone = body.phone;
  const requestedEmployeeId = body.employeeId || body.employee_id;

  if (!email || typeof email !== 'string' || !email.includes('@')) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Validation Error: A valid email address is required.' }));
  }

  const normalizedEmail = email.trim().toLowerCase();

  if (!fullName || typeof fullName !== 'string' || fullName.trim().length < 2) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Validation Error: Full name must be at least 2 characters long.' }));
  }

  const allowedRoles = ['SUPER_ADMIN', 'FINANCE_MANAGER', 'STAFF', 'FINANCE_STAFF', 'FACILITATOR', 'FINANCE_VIEWER', 'STUDENT'];
  const normalizedRole = normalizeCanonicalDbRole(role);
  if (!normalizedRole || !allowedRoles.includes(normalizedRole)) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: `Validation Error: Invalid role "${role}". Allowed: ${allowedRoles.join(', ')}` }));
  }

  const allowedTypes = ['staff', 'facilitator'];
  const normalizedType = String(employeeType || (normalizedRole === 'FACILITATOR' ? 'facilitator' : 'staff')).toLowerCase();
  if (!allowedTypes.includes(normalizedType)) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: `Validation Error: Invalid employeeType "${employeeType}". Allowed: ${allowedTypes.join(', ')}` }));
  }

  const allowedEmploymentStatuses = ['active', 'on_leave', 'suspended', 'deactivated', 'terminated'];
  const normalizedEmploymentStatus = String(rawEmploymentStatus || 'active').trim().toLowerCase();
  if (!allowedEmploymentStatuses.includes(normalizedEmploymentStatus)) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: `Validation Error: Invalid employmentStatus "${rawEmploymentStatus}". Allowed: ${allowedEmploymentStatuses.join(', ')}` }));
  }

  const allowedCompTypes = ['salaried', 'per_session', 'per_hour', 'per_class', 'per_programme', 'fixed_contract'];
  const normalizedCompType = String(
    rawCompensationType || (normalizedType === 'facilitator' ? 'per_session' : 'salaried')
  ).trim().toLowerCase();
  if (!allowedCompTypes.includes(normalizedCompType)) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: `Validation Error: Invalid compensationType "${rawCompensationType}". Allowed: ${allowedCompTypes.join(', ')}` }));
  }

  const basicPayNum = basicPayRaw !== undefined && basicPayRaw !== null && basicPayRaw !== '' ? Number(basicPayRaw) : 0;
  const facilitatorRateNum = facilitatorRateRaw !== undefined && facilitatorRateRaw !== null && facilitatorRateRaw !== ''
    ? Number(facilitatorRateRaw)
    : (normalizedType === 'facilitator' ? 15000 : 0);
  if (!Number.isFinite(basicPayNum) || basicPayNum < 0 || !Number.isFinite(facilitatorRateNum) || facilitatorRateNum < 0) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Validation Error: basicPay and facilitatorRate must be non-negative numbers.' }));
  }

  const passCheck = validatePasswordPolicy(password);
  if (!passCheck.valid) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: `Validation Error: ${passCheck.message}` }));
  }

  // FR-04B.4 (FR-Q-D08): Removed the unpaginated GET /auth/v1/admin/users pre-check
  // (which only scanned page 1 of GoTrue users). Authoritative email uniqueness is
  // enforced by GoTrue POST /auth/v1/admin/users (HTTP 422 / email_exists -> 409 USER_EXISTS)
  // and database unique constraints without exposing or deleting pre-existing users.
  //
  // FR-08 Section 8: Mandatory durable operation idempotency key bound to actor, tenant,
  // and normalized request. Evaluated BEFORE profiles pre-check so retries of COMPLETED
  // or UNCERTAIN operations return safe replay/in-progress status rather than USER_EXISTS.
  const rawIdempotencyKey =
    req.headers['x-idempotency-key'] ||
    req.headers['X-Idempotency-Key'] ||
    body.idempotencyKey ||
    body.idempotency_key ||
    null;

  if (rawIdempotencyKey === null || rawIdempotencyKey === undefined || String(rawIdempotencyKey).trim() === '') {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: 'Validation Error: X-Idempotency-Key header is required for user provisioning.',
      code: 'IDEMPOTENCY_KEY_REQUIRED'
    }));
  }

  const normalizedIdempotencyKey = typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';
  if (
    normalizedIdempotencyKey.length < 8 ||
    normalizedIdempotencyKey.length > 128 ||
    !/^[A-Za-z0-9._:-]+$/.test(normalizedIdempotencyKey)
  ) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: 'Validation Error: X-Idempotency-Key must be 8-128 characters (A-Z, a-z, 0-9, ".", "_", ":", "-").',
      code: 'INVALID_IDEMPOTENCY_KEY'
    }));
  }

  const keyHash = crypto.createHash('sha256').update(normalizedIdempotencyKey).digest('hex');
  const actorHash = crypto.createHash('sha256').update(String(callerUser.id)).digest('hex').slice(0, 16);
  const requestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({
      email: normalizedEmail,
      fullName: fullName.trim(),
      role: normalizedRole,
      employeeType: normalizedType,
      employeeId: requestedEmployeeId ? String(requestedEmployeeId).trim() : null
    }))
    .digest('hex')
    .slice(0, 24);
  const operationId = `idemp_prov_${authoritativeTenantId}_${keyHash.slice(0, 32)}`;
  const buildOpRecord = (state, extra = '') =>
    `actor:${actorHash}|req:${requestHash}|state:${state}${extra}`;
  const parseOpRecord = (raw) => {
    const out = {};
    for (const part of String(raw || '').split('|')) {
      const idx = part.indexOf(':');
      if (idx > 0) out[part.slice(0, idx)] = part.slice(idx + 1);
    }
    return out;
  };
  const respondForExistingOp = (existingRow) => {
    const parsed = parseOpRecord(existingRow && existingRow.resource_id);
    if (!parsed.actor || !parsed.req) {
      res.statusCode = 409;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: 'Duplicate provisioning operation detected for this idempotency key.',
        code: 'DUPLICATE_PROVISION_OPERATION',
        operationId
      }));
    }
    if (parsed.actor !== actorHash) {
      res.statusCode = 409;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: 'Idempotency key conflict: key is already bound to a different administrator.',
        code: 'IDEMPOTENCY_KEY_CONFLICT',
        operationId
      }));
    }
    if (parsed.req !== requestHash) {
      res.statusCode = 409;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: 'Idempotency key conflict: key was already used with different provisioning parameters.',
        code: 'IDEMPOTENCY_KEY_CONFLICT',
        operationId
      }));
    }
    if (parsed.state === 'COMPLETED') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        success: true,
        idempotentReplay: true,
        operationId,
        message: 'Provisioning operation previously completed for this idempotency key.',
        personnel: parsed.pers ? { id: parsed.pers } : null,
        user: parsed.user ? { id: parsed.user, email: normalizedEmail, role: normalizedRole, tenantId: authoritativeTenantId } : null
      }));
    }
    res.statusCode = 409;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: parsed.state === 'UNCERTAIN'
        ? 'Previous provisioning attempt with this idempotency key had an uncertain authentication-provider outcome. Reconcile before retrying.'
        : 'A provisioning operation with this idempotency key is already in progress.',
      code: 'PROVISION_IN_PROGRESS_OR_UNCERTAIN',
      operationId,
      operationState: parsed.state || 'RESERVED'
    }));
  };

  let createdOpReservationByThisOp = false;
  try {
    const existingOp = await httpsRequest(
      `${supabaseUrl}/rest/v1/idempotency_keys?tenant_id=eq.${authoritativeTenantId}&id=eq.${encodeURIComponent(operationId)}&select=id,resource_id`,
      { method: 'GET', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` } }
    );
    if (existingOp.status === 200 && Array.isArray(existingOp.body) && existingOp.body.length > 0) {
      return respondForExistingOp(existingOp.body[0]);
    }

    const opReserveRes = await httpsRequest(
      `${supabaseUrl}/rest/v1/idempotency_keys`,
      {
        method: 'POST',
        headers: {
          'apikey': secretKey,
          'Authorization': `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=representation'
        }
      },
      {
        id: operationId,
        tenant_id: authoritativeTenantId,
        idempotency_key: `provision_user_${keyHash}`,
        resource_type: 'provision_user_operation',
        resource_id: buildOpRecord('RESERVED', `|email:${normalizedEmail}`)
      }
    );

    if (opReserveRes.status === 409) {
      const winnerRes = await httpsRequest(
        `${supabaseUrl}/rest/v1/idempotency_keys?tenant_id=eq.${authoritativeTenantId}&id=eq.${encodeURIComponent(operationId)}&select=id,resource_id`,
        { method: 'GET', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` } }
      );
      if (winnerRes.status === 200 && Array.isArray(winnerRes.body) && winnerRes.body.length > 0) {
        return respondForExistingOp(winnerRes.body[0]);
      }
      res.statusCode = 409;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: 'Duplicate provisioning operation detected for this idempotency key.',
        code: 'DUPLICATE_PROVISION_OPERATION',
        operationId
      }));
    }
    if (opReserveRes.status >= 400) {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: 'Unable to reserve durable provisioning operation identity at this time.',
        code: 'OPERATION_RESERVATION_FAILED',
        operationId
      }));
    }
    createdOpReservationByThisOp = true;
  } catch (err) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: 'Unable to reserve durable provisioning operation identity at this time.',
      code: 'OPERATION_RESERVATION_FAILED',
      operationId
    }));
  }

  const updateOpState = async (state, extra = '') => {
    try {
      await httpsRequest(
        `${supabaseUrl}/rest/v1/idempotency_keys?id=eq.${encodeURIComponent(operationId)}&tenant_id=eq.${authoritativeTenantId}`,
        {
          method: 'PATCH',
          headers: {
            'apikey': secretKey,
            'Authorization': `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
            'Prefer': 'return=minimal'
          }
        },
        { resource_id: buildOpRecord(state, extra) }
      );
    } catch (_) {}
  };

  const releaseOpReservationIfOwned = async () => {
    if (!createdOpReservationByThisOp) return;
    try {
      await httpsRequest(
        `${supabaseUrl}/rest/v1/idempotency_keys?id=eq.${encodeURIComponent(operationId)}&tenant_id=eq.${authoritativeTenantId}`,
        { method: 'DELETE', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}`, 'Prefer': 'return=minimal' } }
      );
      createdOpReservationByThisOp = false;
    } catch (_) {}
  };

  // Pre-check for duplicate email in public.profiles (M1 D5: service_role SELECT allowed)
  // Runs AFTER durable idempotency check so COMPLETED/UNCERTAIN retries never mask as USER_EXISTS.
  let existingProfile = null;
  try {
    const profLookup = await httpsRequest(
      `${supabaseUrl}/rest/v1/profiles?email=eq.${encodeURIComponent(normalizedEmail)}&select=id,email`,
      { method: 'GET', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` } }
    );
    if (profLookup.status === 200 && Array.isArray(profLookup.body) && profLookup.body.length > 0) {
      existingProfile = profLookup.body[0];
    }
  } catch (err) {
    await releaseOpReservationIfOwned();
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Unable to verify existing user identity at this time.', code: 'IDENTITY_LOOKUP_FAILED' }));
  }

  if (existingProfile) {
    await releaseOpReservationIfOwned();
    res.statusCode = 409;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: `A user account with email "${normalizedEmail}" already exists in the system.`,
      code: 'USER_EXISTS'
    }));
  }

  // Step 1: Create genuine auth user (track strictly whether created by THIS operation — DEC-H10C-07)
  let createdAuthUser = null;
  let createdAuthUserByThisOp = false;
  let createdProfileId = null;
  let createdPersonnelId = null;
  let createdMembershipByThisOp = false;

  try {
    const createAuthRes = await httpsRequest(
      `${supabaseUrl}/auth/v1/admin/users`,
      { method: 'POST', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}`, 'Content-Type': 'application/json' } },
      {
        email: normalizedEmail,
        password: password,
        email_confirm: true,
        user_metadata: {
          full_name: fullName.trim()
        }
      }
    );

    if (createAuthRes.status >= 400 || !createAuthRes.body || !createAuthRes.body.id) {
      const errMsg = createAuthRes.body?.msg || createAuthRes.body?.message || 'Failed to create user in authentication directory.';
      const isDuplicateIdentity =
        createAuthRes.status === 422 ||
        createAuthRes.body?.error_code === 'email_exists' ||
        /already registered|already been registered|email_exists|duplicate/i.test(String(errMsg));
      if (createAuthRes.status >= 500) {
        // Uncertain provider outcome on 5xx: preserve reservation so retry cannot duplicate Auth users
        await updateOpState('UNCERTAIN', `|email:${normalizedEmail}`);
        res.statusCode = 504;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({
          error: 'Authentication provider returned an indeterminate server error. Reservation retained to prevent duplicate provisioning; reconcile before retrying.',
          code: 'AUTH_PROVISION_UNCERTAIN',
          operationId
        }));
      }
      await releaseOpReservationIfOwned();
      const statusCode = isDuplicateIdentity ? 409 : 500;
      res.statusCode = statusCode;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: isDuplicateIdentity
          ? `A user account with email "${normalizedEmail}" already exists in the system.`
          : errMsg,
        code: isDuplicateIdentity ? 'USER_EXISTS' : 'AUTH_PROVISION_FAILED',
        operationId
      }));
    }

    createdAuthUser = createAuthRes.body;
    createdAuthUserByThisOp = true;
  } catch (err) {
    // Uncertain network/timeout outcome: NEVER delete the durable reservation!
    await updateOpState('UNCERTAIN', `|email:${normalizedEmail}`);
    res.statusCode = 504;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: `Auth API communication error (${err.message}); operation reservation retained to prevent duplicate provisioning.`,
      code: 'AUTH_PROVISION_UNCERTAIN',
      operationId
    }));
  }

  // Safe compensation helper (DEC-H10C-07 & FR-04B.4):
  // - Compensates ONLY records created by THIS specific operation (never pre-existing accounts).
  // - If auth.users deletion fails AFTER tenant_memberships was inserted, immediately
  //   quarantines the newly created membership (status = 'suspended') via the authenticated
  //   caller's JWT so an unaudited account can NEVER remain active, and records a durable
  //   reconciliation marker in idempotency_keys.
  const recordDurableReconciliationMarker = async (stage, rollbackErrors, quarantinedMembership) => {
    try {
      const markerId = `reconcile_${operationId}`;
      await httpsRequest(
        `${supabaseUrl}/rest/v1/idempotency_keys`,
        {
          method: 'POST',
          headers: {
            'apikey': secretKey,
            'Authorization': `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
            'Prefer': 'return=minimal'
          }
        },
        {
          id: markerId,
          tenant_id: authoritativeTenantId,
          idempotency_key: `${markerId}_${stage}`,
          resource_type: 'provision_reconciliation_required',
          resource_id: JSON.stringify({
            stage,
            authUserId: createdAuthUserByThisOp && createdAuthUser ? createdAuthUser.id : null,
            profileId: createdProfileId,
            personnelId: createdPersonnelId,
            quarantinedMembership,
            errors: rollbackErrors
          }).slice(0, 250)
        }
      );
    } catch (_) {}
  };

  const compensate = async (failureStage = 'unknown') => {
    const rollbackErrors = [];
    let quarantinedMembership = false;

    if (createdPersonnelId) {
      try {
        const pDel = await httpsRequest(
          `${supabaseUrl}/rest/v1/personnel?id=eq.${encodeURIComponent(createdPersonnelId)}&tenant_id=eq.${authoritativeTenantId}`,
          { method: 'DELETE', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}`, 'Prefer': 'return=minimal' } }
        );
        if (pDel.status >= 400) rollbackErrors.push(`personnel_delete_${pDel.status}`);
      } catch (e) { rollbackErrors.push(`personnel_delete_${e.message}`); }
    }

    if (createdProfileId) {
      try {
        // M1 D5: service_role retains DELETE on public.profiles
        const prDel = await httpsRequest(
          `${supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(createdProfileId)}`,
          { method: 'DELETE', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}`, 'Prefer': 'return=minimal' } }
        );
        if (prDel.status >= 400) rollbackErrors.push(`profile_delete_${prDel.status}`);
      } catch (e) { rollbackErrors.push(`profile_delete_${e.message}`); }
    }

    let authUserDeleted = false;
    if (createdAuthUserByThisOp && createdAuthUser && createdAuthUser.id) {
      try {
        const aDel = await httpsRequest(
          `${supabaseUrl}/auth/v1/admin/users/${createdAuthUser.id}`,
          { method: 'DELETE', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` } }
        );
        if (aDel.status >= 400 && aDel.status !== 404) {
          rollbackErrors.push(`auth_delete_${aDel.status}`);
        } else {
          authUserDeleted = true;
        }
      } catch (e) { rollbackErrors.push(`auth_delete_${e.message}`); }
    }

    // Fail-closed quarantine: if auth_delete failed after membership insertion,
    // suspend the newly created membership immediately via caller JWT (M1 D6 UPDATE allowed)
    // so an unaudited provisioned identity can never authenticate into the tenant.
    if (createdMembershipByThisOp && !authUserDeleted && createdAuthUser && createdAuthUser.id) {
      try {
        const qRes = await httpsRequest(
          `${supabaseUrl}/rest/v1/tenant_memberships?tenant_id=eq.${authoritativeTenantId}&user_id=eq.${encodeURIComponent(createdAuthUser.id)}`,
          {
            method: 'PATCH',
            headers: {
              'apikey': authApiKey,
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json',
              'Prefer': 'return=minimal'
            }
          },
          {
            status: 'suspended',
            updated_at: new Date().toISOString()
          }
        );
        if (qRes.status < 400) {
          quarantinedMembership = true;
        } else {
          rollbackErrors.push(`membership_quarantine_${qRes.status}`);
        }
      } catch (e) {
        rollbackErrors.push(`membership_quarantine_${e.message}`);
      }
    }

    if (rollbackErrors.length === 0) {
      await releaseOpReservationIfOwned();
    } else {
      await recordDurableReconciliationMarker(failureStage, rollbackErrors, quarantinedMembership);
    }

    return { rollbackErrors, quarantinedMembership };
  };

  // Step 2: Synchronize 6-column global public.profiles (Option B + M1 D5: service_role INSERT)
  const nowIso = new Date().toISOString();
  try {
    const profileInsertRes = await httpsRequest(
      `${supabaseUrl}/rest/v1/profiles`,
      {
        method: 'POST',
        headers: {
          'apikey': secretKey,
          'Authorization': `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        }
      },
      {
        id: createdAuthUser.id,
        email: normalizedEmail,
        full_name: fullName.trim(),
        created_at: nowIso,
        updated_at: nowIso
      }
    );

    if (profileInsertRes.status >= 400) {
      const { rollbackErrors: rbErrs } = await compensate('profile_sync');
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: rbErrs.length > 0
          ? `CRITICAL_PARTIAL_FAILURE: Profile creation failed and compensation encountered errors (${rbErrs.join(', ')}). Manual recovery required.`
          : 'Database error: Failed to synchronize global profile record.',
        code: rbErrs.length > 0 ? 'CRITICAL_PARTIAL_FAILURE' : 'PROFILE_SYNC_FAILED',
        operationId
      }));
    }
    createdProfileId = createdAuthUser.id;
  } catch (err) {
    const { rollbackErrors: rbErrs } = await compensate('profile_sync_exception');
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: rbErrs.length > 0
        ? `CRITICAL_PARTIAL_FAILURE: Profile sync threw (${err.message}) and compensation failed (${rbErrs.join(', ')}).`
        : `Internal error synchronizing profile: ${err.message}`,
      code: rbErrs.length > 0 ? 'CRITICAL_PARTIAL_FAILURE' : 'PROFILE_SYNC_FAILED',
      operationId
    }));
  }

  // Allocate sequential employee ID only after identity & profile creation succeed
  // (prevents duplicate email rejections from burning sequence numbers)
  let allocatedEmployeeId = null;
  try {
    allocatedEmployeeId = await allocateAuthoritativePersonnelId(
      supabaseUrl,
      secretKey,
      authoritativeTenantId,
      normalizedType,
      requestedEmployeeId
    );
  } catch (err) {
    const { rollbackErrors: rbErrs } = await compensate('employee_id_allocation');
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: rbErrs.length > 0
        ? `CRITICAL_PARTIAL_FAILURE: Employee ID allocation failed (${err.message}) and compensation failed (${rbErrs.join(', ')}).`
        : `Failed to allocate sequential employee ID: ${err.message}`,
      code: rbErrs.length > 0 ? 'CRITICAL_PARTIAL_FAILURE' : 'EMPLOYEE_ID_ALLOCATION_FAILED',
      operationId
    }));
  }

  // Step 3: Insert into public.personnel
  const personnelId = `pers_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  let createdPersonnel = null;

  try {
    const persInsertRes = await httpsRequest(
      `${supabaseUrl}/rest/v1/personnel`,
      {
        method: 'POST',
        headers: {
          'apikey': secretKey,
          'Authorization': `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=representation'
        }
      },
      {
        id: personnelId,
        tenant_id: authoritativeTenantId,
        user_id: createdAuthUser.id,
        employee_id: allocatedEmployeeId,
        first_name: firstName ? String(firstName).trim() : null,
        last_name: lastName ? String(lastName).trim() : null,
        full_name: fullName.trim(),
        email: normalizedEmail,
        phone: phone ? phone.trim() : null,
        employee_type: normalizedType,
        department: department ? department.trim() : (normalizedType === 'facilitator' ? 'Academic Delivery' : 'Operations'),
        job_title: jobTitle ? String(jobTitle).trim() : (normalizedType === 'facilitator' ? 'Facilitator' : 'Staff Member'),
        employment_status: normalizedEmploymentStatus,
        date_joined: dateJoined ? String(dateJoined).trim() : null,
        bank_name: bankName ? String(bankName).trim() : null,
        account_name: accountName ? String(accountName).trim() : fullName.trim(),
        account_number: accountNumber ? String(accountNumber).trim() : null,
        compensation_type: normalizedCompType,
        basic_pay: basicPayNum,
        facilitator_rate: facilitatorRateNum,
        rate_type: rateType ? String(rateType).trim() : 'session',
        notes: notes ? String(notes).trim() : null,
        created_at: nowIso,
        updated_at: nowIso
      }
    );

    if (persInsertRes.status >= 400) {
      const { rollbackErrors: rbErrs } = await compensate('personnel_insert');
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: rbErrs.length > 0
          ? `CRITICAL_PARTIAL_FAILURE: Personnel creation failed and compensation failed (${rbErrs.join(', ')}).`
          : 'Database error: Failed to create personnel record.',
        code: rbErrs.length > 0 ? 'CRITICAL_PARTIAL_FAILURE' : 'PERSONNEL_INSERT_FAILED',
        operationId
      }));
    }

    createdPersonnelId = personnelId;
    createdPersonnel = Array.isArray(persInsertRes.body) ? persInsertRes.body[0] : persInsertRes.body;
  } catch (err) {
    const { rollbackErrors: rbErrs } = await compensate('personnel_insert_exception');
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: rbErrs.length > 0
        ? `CRITICAL_PARTIAL_FAILURE: Personnel insert threw (${err.message}) and compensation failed (${rbErrs.join(', ')}).`
        : `Internal error creating personnel record: ${err.message}`,
      code: rbErrs.length > 0 ? 'CRITICAL_PARTIAL_FAILURE' : 'PERSONNEL_INSERT_FAILED',
      operationId
    }));
  }

  // Step 4: Insert into public.tenant_memberships with status='invited' (FR-06B D-05-PRV fail-closed!)
  // An incomplete provisioning operation, crash, timeout, or audit outage can NEVER leave an active
  // usable membership. Activation happens ONLY atomically in Step 5 alongside mandatory PROVISION_USER audit.
  try {
    const memInsertRes = await httpsRequest(
      `${supabaseUrl}/rest/v1/tenant_memberships`,
      {
        method: 'POST',
        headers: {
          'apikey': authApiKey,
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal'
        }
      },
      {
        tenant_id: authoritativeTenantId,
        user_id: createdAuthUser.id,
        role: normalizedRole,
        status: 'invited',
        created_at: nowIso,
        updated_at: nowIso
      }
    );

    if (memInsertRes.status >= 400) {
      const { rollbackErrors: rbErrs } = await compensate('membership_insert');
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: rbErrs.length > 0
          ? `CRITICAL_PARTIAL_FAILURE: Membership creation failed and compensation failed (${rbErrs.join(', ')}).`
          : 'Database error: Failed to create organization membership record.',
        code: rbErrs.length > 0 ? 'CRITICAL_PARTIAL_FAILURE' : 'MEMBERSHIP_INSERT_FAILED',
        operationId,
        hasActiveAccess: false
      }));
    }
    createdMembershipByThisOp = true;
  } catch (err) {
    const { rollbackErrors: rbErrs } = await compensate('membership_insert_exception');
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: rbErrs.length > 0
        ? `CRITICAL_PARTIAL_FAILURE: Membership insert threw (${err.message}) and compensation failed (${rbErrs.join(', ')}).`
        : `Internal error creating organization membership: ${err.message}`,
      code: rbErrs.length > 0 ? 'CRITICAL_PARTIAL_FAILURE' : 'MEMBERSHIP_INSERT_FAILED',
      operationId,
      hasActiveAccess: false
    }));
  }

  // Step 5: Atomic database activation ('invited' -> 'active') + mandatory PROVISION_USER audit RPC
  // FR-06B D-05-PRV / D-05-AUD: If activation or audit fails, PostgreSQL rolls back BOTH atomically,
  // leaving the membership in non-usable 'invited' state even if compensation/quarantine/marker all fail.
  try {
    const auditId = `aud_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const activateRes = await httpsRequest(
      `${supabaseUrl}/rest/v1/rpc/activate_provisioned_user_with_audit`,
      {
        method: 'POST',
        headers: {
          'apikey': authApiKey,
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=representation'
        }
      },
      {
        p_tenant_id: authoritativeTenantId,
        p_target_user_id: createdAuthUser.id,
        p_personnel_id: personnelId,
        p_audit_id: auditId,
        p_reason: `Admin provisioned user ${fullName.trim()} (${allocatedEmployeeId}) with role ${normalizedRole} [op:${operationId}].`
      }
    );
    if (activateRes.status >= 400 || !activateRes.body || activateRes.body.ok !== true) {
      const { rollbackErrors: rbErrs, quarantinedMembership } = await compensate('audit_log_failure');
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: rbErrs.length === 0
          ? 'Authoritative security audit logging and activation failed; newly created provisioning records were rolled back.'
          : `Authoritative security audit logging and activation failed and compensation encountered errors (${rbErrs.join(', ')}). Account remains non-active (${quarantinedMembership ? 'suspended' : 'invited'}); reconciliation required.`,
        code: 'AUDIT_LOG_FAILED_AFTER_PROVISION',
        operationId,
        hasActiveAccess: false,
        membershipStatus: rbErrs.length === 0 ? 'deleted' : (quarantinedMembership ? 'suspended' : 'invited'),
        compensated: rbErrs.length === 0,
        quarantinedMembership,
        reconciliationRequired: rbErrs.length > 0
      }));
    }
  } catch (err) {
    const { rollbackErrors: rbErrs, quarantinedMembership } = await compensate('audit_log_exception');
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: rbErrs.length === 0
        ? `Authoritative security audit logging and activation failed (${err.message}); newly created provisioning records were rolled back.`
        : `Authoritative security audit logging and activation failed (${err.message}) and compensation encountered errors (${rbErrs.join(', ')}). Account remains non-active (${quarantinedMembership ? 'suspended' : 'invited'}); reconciliation required.`,
      code: 'AUDIT_LOG_FAILED_AFTER_PROVISION',
      operationId,
      hasActiveAccess: false,
      membershipStatus: rbErrs.length === 0 ? 'deleted' : (quarantinedMembership ? 'suspended' : 'invited'),
      compensated: rbErrs.length === 0,
      quarantinedMembership,
      reconciliationRequired: rbErrs.length > 0
    }));
  }

  // Mark durable idempotency record COMPLETED (enables safe replay on network drops)
  await updateOpState('COMPLETED', `|user:${createdAuthUser.id}|pers:${personnelId}`);

  res.statusCode = 201;
  res.setHeader('Content-Type', 'application/json');
  return res.end(JSON.stringify({
    success: true,
    operationId,
    message: `User ${fullName.trim()} (${allocatedEmployeeId}) provisioned successfully with role ${normalizedRole}.`,
    personnel: createdPersonnel || { id: personnelId, employee_id: allocatedEmployeeId },
    user: {
      id: createdAuthUser.id,
      email: createdAuthUser.email,
      fullName: fullName.trim(),
      role: normalizedRole,
      employeeType: normalizedType,
      employeeId: allocatedEmployeeId,
      personnelId: personnelId,
      tenantId: authoritativeTenantId
    }
  }));
}

/**
 * -------------------------------------------------------------
 * ACTION 2: DELETE PERSONNEL
 * -------------------------------------------------------------
 */
async function handleDeletePersonnel(req, res, body) {
  const creds = resolveGuardedCredentialsOrRespond(res);
  if (!creds) return;
  const { secretKey, authApiKey, supabaseUrl } = creds;

  const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token || token.split('.').length !== 3) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Unauthorized: A valid Supabase access token is required.' }));
  }

  let callerUser = null;
  try {
    const userRes = await httpsRequest(
      `${supabaseUrl}/auth/v1/user`,
      { method: 'GET', headers: { 'apikey': authApiKey, 'Authorization': `Bearer ${token}` } }
    );
    if (userRes.status === 200 && userRes.body && userRes.body.id) {
      callerUser = userRes.body;
    }
  } catch (err) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Unauthorized: Failed to authenticate token.' }));
  }

  if (!callerUser) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Unauthorized: Token is expired or invalid.' }));
  }

  // Authoritative Role & Tenant Resolution via authenticated caller JWT (M1 D6/D7 + DEC-H10C-01)
  const requestedTenantId =
    req.headers['x-tenant-id'] || req.headers['X-Tenant-Id'] || body.tenantId || body.tenant_id || null;
  const callerAuth = await resolveAuthenticatedCallerMembership({
    supabaseUrl,
    authApiKey,
    userToken: token,
    callerUserId: callerUser.id,
    requestedTenantId,
    allowedRoles: ['SUPER_ADMIN', 'FINANCE_MANAGER']
  });

  if (!callerAuth.ok) {
    res.statusCode = callerAuth.statusCode;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: callerAuth.error, code: callerAuth.code }));
  }

  const callerRole = callerAuth.role;
  const authoritativeTenantId = callerAuth.tenantId;

  const persId = body.personnelId || body.id;
  if (!persId || typeof persId !== 'string' || !persId.trim()) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Validation Error: personnelId is required.' }));
  }
  const cleanPersId = persId.trim();

  let targetPersonnel = null;
  try {
    const pRes = await httpsRequest(
      `${supabaseUrl}/rest/v1/personnel?id=eq.${encodeURIComponent(cleanPersId)}&tenant_id=eq.${authoritativeTenantId}&select=*`,
      { method: 'GET', headers: { 'apikey': authApiKey, 'Authorization': `Bearer ${token}` } }
    );
    if (pRes.status !== 200) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: 'Database error querying personnel record.' }));
    }
    if (Array.isArray(pRes.body) && pRes.body.length > 0) {
      targetPersonnel = pRes.body[0];
    }
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: `Database error querying personnel: ${err.message}` }));
  }

  if (!targetPersonnel) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: `Personnel record "${cleanPersId}" not found in this organization.` }));
  }

  const authUserId = targetPersonnel.user_id;

  if (authUserId && authUserId === callerUser.id) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Security Violation: Administrators cannot delete their own account.' }));
  }

  // DEC-H10C-07 & M1 D6/D7: Personnel deletion, tenant membership revocation, and
  // global Supabase Auth identity deletion are strictly distinct operations.
  // Never execute DELETE on public.tenant_memberships (revoked by M1 D6/D7), never
  // silently convert deletion into suspension, and never delete global auth.users here.
  if (authUserId) {
    res.statusCode = 409;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: 'LINKED_PORTAL_ACCOUNT_REQUIRES_SEPARATE_OFFBOARDING: This personnel record is linked to a portal user identity. Revoke or suspend tenant access via /api/admin/users first; global Auth identities and tenant memberships are never deleted by personnel deletion.',
      code: 'LINKED_PORTAL_ACCOUNT_REQUIRES_SEPARATE_OFFBOARDING',
      userId: authUserId,
      recommendedAction: 'Use People & Access (/api/admin/users) to suspend/revoke tenant access (with atomic last-Super-Admin protection), and use /api/admin/personnel for HR record management.'
    }));
  }

  // Fail-closed 7-table dependency validation (aligned with app/api/admin/personnel/route.ts & M1 D1)
  const blockers = [];
  const authHeaders = { 'apikey': authApiKey, 'Authorization': `Bearer ${token}` };
  const depChecks = [
    {
      type: 'PAYSLIPS',
      url: `${supabaseUrl}/rest/v1/payslips?personnel_id=eq.${encodeURIComponent(cleanPersId)}&tenant_id=eq.${authoritativeTenantId}&select=id`,
      msg: n => `${n} financial payslip record(s) exist for this employee.`
    },
    {
      type: 'FACILITATOR_SESSIONS',
      url: `${supabaseUrl}/rest/v1/facilitator_sessions?facilitator_id=eq.${encodeURIComponent(cleanPersId)}&tenant_id=eq.${authoritativeTenantId}&select=id`,
      msg: n => `${n} teaching session delivery log(s) exist for this facilitator.`
    },
    {
      type: 'FACILITATOR_REPORTS',
      url: `${supabaseUrl}/rest/v1/facilitator_reports?facilitator_id=eq.${encodeURIComponent(cleanPersId)}&tenant_id=eq.${authoritativeTenantId}&select=id`,
      msg: n => `${n} training delivery report(s) exist for this facilitator.`
    },
    {
      type: 'TRAINING_SESSIONS',
      url: `${supabaseUrl}/rest/v1/training_sessions?facilitator_id=eq.${encodeURIComponent(cleanPersId)}&tenant_id=eq.${authoritativeTenantId}&select=id`,
      msg: n => `${n} classroom session(s) are assigned to this instructor.`
    },
    {
      type: 'MEETINGS',
      url: `${supabaseUrl}/rest/v1/meetings?facilitator_id=eq.${encodeURIComponent(cleanPersId)}&tenant_id=eq.${authoritativeTenantId}&select=id`,
      msg: n => `${n} meeting assignment(s) exist for this facilitator.`
    },
    {
      type: 'COHORTS',
      url: `${supabaseUrl}/rest/v1/cohorts?lead_facilitator_id=eq.${encodeURIComponent(cleanPersId)}&tenant_id=eq.${authoritativeTenantId}&select=id`,
      msg: n => `This facilitator is designated Lead Instructor on ${n} student cohort(s).`
    },
    {
      type: 'AUDIT_LOG',
      url: `${supabaseUrl}/rest/v1/finance_audit_log?entity_type=eq.personnel&entity_id=eq.${encodeURIComponent(cleanPersId)}&tenant_id=eq.${authoritativeTenantId}&select=id`,
      msg: n => `${n} personnel audit record(s) reference this personnel record.`
    }
  ];

  for (const dep of depChecks) {
    try {
      const depRes = await httpsRequest(dep.url, { method: 'GET', headers: authHeaders });
      if (depRes.status !== 200 || !Array.isArray(depRes.body)) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({
          error: `DEPENDENCY_CHECK_UNAVAILABLE: Unable to verify ${dep.type} dependencies. Deletion aborted fail-closed.`,
          code: 'DEPENDENCY_CHECK_UNAVAILABLE'
        }));
      }
      if (depRes.body.length > 0) {
        blockers.push({ type: dep.type, count: depRes.body.length, message: dep.msg(depRes.body.length) });
      }
    } catch (err) {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: `DEPENDENCY_CHECK_UNAVAILABLE: Unable to verify ${dep.type} dependencies. Deletion aborted fail-closed.`,
        code: 'DEPENDENCY_CHECK_UNAVAILABLE'
      }));
    }
  }

  if (blockers.length > 0) {
    res.statusCode = 409;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: 'DELETION_BLOCKED: Personnel record cannot be permanently deleted because active operational/financial records depend on it.',
      code: 'DEPENDENCIES_EXIST',
      blockers,
      recommendedAction: 'To preserve financial audit integrity, set the personnel status to "inactive" rather than deleting.'
    }));
  }

  // Delete ONLY public.personnel (tenant-scoped; never touches tenant_memberships or auth.users)
  try {
    const delRes = await httpsRequest(
      `${supabaseUrl}/rest/v1/personnel?id=eq.${encodeURIComponent(cleanPersId)}&tenant_id=eq.${authoritativeTenantId}`,
      { method: 'DELETE', headers: { ...authHeaders, 'Prefer': 'return=representation' } }
    );
    if (delRes.status >= 400) {
      const isFkViolation = delRes.status === 409 || String(delRes.body?.code || '') === '23503';
      res.statusCode = isFkViolation ? 409 : 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: isFkViolation
          ? 'Cannot permanently delete personnel because dependent records exist.'
          : 'Failed to delete personnel record.',
        code: isFkViolation ? 'DEPENDENCIES_EXIST' : 'PERSONNEL_DELETE_FAILED'
      }));
    }
    if (Array.isArray(delRes.body) && delRes.body.length === 0) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: 'Personnel record was already deleted or no longer exists in this tenant.',
        code: 'ALREADY_DELETED'
      }));
    }
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: `Failed to delete personnel record: ${err.message}` }));
  }

  // Fail-closed audit logging (M1 D1: authenticated INSERT with Prefer: return=minimal)
  try {
    const auditId = `aud_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const auditRes = await httpsRequest(
      `${supabaseUrl}/rest/v1/finance_audit_log`,
      {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }
      },
      {
        id: auditId,
        tenant_id: authoritativeTenantId,
        actor_id: callerUser.id,
        actor_role: callerRole,
        action: 'DELETE_PERSONNEL',
        entity_type: 'personnel',
        entity_id: cleanPersId,
        entity_name: targetPersonnel.full_name,
        source: 'supabase_app',
        reason: `Deleted unlinked personnel ${targetPersonnel.full_name} (${targetPersonnel.employee_id || 'ID'}) after 7-table zero-dependency verification.`
      }
    );
    if (auditRes.status >= 400) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: 'Personnel deleted, but authoritative security audit logging failed.',
        code: 'AUDIT_LOG_FAILED_AFTER_DELETE'
      }));
    }
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: `Authoritative security audit logging failed: ${err.message}`,
      code: 'AUDIT_LOG_FAILED_AFTER_DELETE'
    }));
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  return res.end(JSON.stringify({
    success: true,
    message: `Personnel ${targetPersonnel.full_name} (${targetPersonnel.employee_id}) successfully deleted.`,
    deleted: {
      id: cleanPersId,
      name: targetPersonnel.full_name,
      employee_id: targetPersonnel.employee_id,
      employee_type: targetPersonnel.employee_type,
      user_id: null,
      auth_deleted: false,
      verified_clean: true
    }
  }));
}

/**
 * -------------------------------------------------------------
 * MAIN DISPATCHER
 * -------------------------------------------------------------
 */
async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, apikey, X-Tenant-Id, X-Clasptek-Webhook-Secret, X-Clasptek-Signature, X-Clasptek-Timestamp');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Method Not Allowed. Only POST is supported.' }));
  }

  const reqUrl = new URL(req.url, 'http://localhost');
  const pathname = reqUrl.pathname;
  let action = reqUrl.searchParams.get('action');

  let body = {};
  try {
    body = await parseRequestBody(req);
  } catch (_) {}

  if (!action) {
    if (pathname.includes('provision-user')) action = 'provision-user';
    else if (pathname.includes('delete-personnel')) action = 'delete-personnel';
    else if (pathname.includes('google-forms') || pathname.includes('intake')) action = 'google-forms-intake';
    else if (body.action) action = body.action;
  }

  if (action === 'provision-user' || action === 'provision') {
    return handleProvisionUser(req, res, body);
  }

  if (action === 'delete-personnel' || action === 'delete') {
    return handleDeletePersonnel(req, res, body);
  }

  if (action === 'google-forms-intake' || action === 'google-forms' || action === 'intake') {
    return handleGoogleFormsIntake(req, res, body);
  }

  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');
  return res.end(JSON.stringify({
    error: 'NOT_FOUND',
    message: `Unknown administrative action "${action || pathname}". Supported actions: provision-user, delete-personnel, google-forms-intake.`
  }));
}

handler.resolveCredentials = resolveCredentials;
handler.setTestHttpsInterceptor = setTestHttpsInterceptor;
handler.timingSafeStringEqual = timingSafeStringEqual;
module.exports = handler;

function verifyHmacSig(signature, secret, headers, body) {
  try {
    const timestamp = headers['x-clasptek-timestamp'] || '';
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
  } catch (_) {
    return false;
  }
}

/**
 * -------------------------------------------------------------
 * ACTION 3: GOOGLE FORMS & SHEETS INTAKE (AUTHORITATIVE ADMISSIONS)
 * -------------------------------------------------------------
 */
async function handleGoogleFormsIntake(req, res, body) {
  const creds = resolveGuardedCredentialsOrRespond(res);
  if (!creds) return;
  const { secretKey, authApiKey, supabaseUrl } = creds;

  // 1. Dual Authentication Gate (Timing-Safe Webhook vs Authenticated Staff JWT)
  const webhookSecret = (process.env.CLASPTEK_INTAKE_WEBHOOK_SECRET || process.env.CLASPTEK_WEBHOOK_SECRET || '').trim();
  const incomingSecret = String(req.headers['x-clasptek-webhook-secret'] || req.headers['x-webhook-secret'] || '').trim();
  const incomingSig = String(req.headers['x-clasptek-signature'] || '').trim();
  const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  let authType = null;
  let callerUser = null;
  let authoritativeTenantId = null;

  // Timing-safe webhook authentication (H10C DEC-H10C-03)
  if (
    webhookSecret &&
    (timingSafeStringEqual(incomingSecret, webhookSecret) ||
      (incomingSig && verifyHmacSig(incomingSig, webhookSecret, req.headers, body)))
  ) {
    authType = 'WEBHOOK';
  } else if (bearerToken && bearerToken.split('.').length === 3) {
    // Check Authenticated Staff JWT strictly under caller's authenticated context (M1 D6/D7 + DEC-H10C-01)
    try {
      const userRes = await httpsRequest(
        `${supabaseUrl}/auth/v1/user`,
        { method: 'GET', headers: { 'apikey': authApiKey, 'Authorization': `Bearer ${bearerToken}` } }
      );
      if (userRes.status === 200 && userRes.body && userRes.body.id) {
        callerUser = userRes.body;
      }
    } catch (_) {}

    if (callerUser) {
      const requestedTenantId =
        req.headers['x-tenant-id'] || req.headers['X-Tenant-Id'] || body.tenantId || body.tenant_id || null;
      const callerAuth = await resolveAuthenticatedCallerMembership({
        supabaseUrl,
        authApiKey,
        userToken: bearerToken,
        callerUserId: callerUser.id,
        requestedTenantId,
        allowedRoles: ['SUPER_ADMIN', 'FINANCE_MANAGER', 'STAFF']
      });
      if (!callerAuth.ok) {
        res.statusCode = callerAuth.statusCode;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ error: callerAuth.code, message: callerAuth.error }));
      }
      authType = 'STAFF_JWT';
      authoritativeTenantId = callerAuth.tenantId;
    }
  }

  if (!authType) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: 'UNAUTHORIZED',
      message: 'Access Denied: Valid X-Clasptek-Webhook-Secret header or authorized staff Bearer token required.'
    }));
  }

  // 2. Fail-Closed Server-Side Tenant Resolution (DEC-H10C-03 & M1 D3)
  //    Never query public.tenants via service_role, never fall back to a hardcoded UUID,
  //    and never assume clasptek_main without explicit operator configuration.
  let resolvedTenantId = authoritativeTenantId;
  if (authType === 'WEBHOOK') {
    const configuredIntakeTenantId = (process.env.CLASPTEK_INTAKE_TENANT_ID || '').trim();
    if (!configuredIntakeTenantId || !isValidUuid(configuredIntakeTenantId)) {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: 'INTAKE_TENANT_NOT_CONFIGURED',
        message: 'Intake webhook rejected fail-closed: CLASPTEK_INTAKE_TENANT_ID must be explicitly configured with an operator-approved tenant UUID.'
      }));
    }
    resolvedTenantId = configuredIntakeTenantId;
  }

  if (!resolvedTenantId || !isValidUuid(resolvedTenantId)) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: 'TENANT_RESOLUTION_FAILED',
      message: 'Authoritative tenant could not be resolved.'
    }));
  }

  // Reject client-supplied cross-tenant tampering
  const clientTenant = body.tenant_id || body.tenantId;
  if (clientTenant && String(clientTenant).trim() !== resolvedTenantId) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: 'CROSS_TENANT_REJECTED',
      message: 'Cross-tenant write rejected. Client tenant does not match authoritative server tenant.'
    }));
  }

  // 3. Process Single or Batch Submissions
  const rawSubmissions = Array.isArray(body.submissions) ? body.submissions : [body];
  if (rawSubmissions.length === 0 || !rawSubmissions[0] || (typeof rawSubmissions[0] !== 'object')) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'INVALID_PAYLOAD', message: 'No submission data provided.' }));
  }

  const results = [];

  for (const raw of rawSubmissions) {
    // 4. Resolve source_submission_id
    let submissionId = String(
      raw.responseId || raw.response_id || raw.formSubmissionId || raw.source_submission_id || raw.sourceSubmissionId || ''
    ).trim();

    if (!submissionId) {
      const genUuid = (typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : crypto.randomBytes(16).toString('hex');
      submissionId = `CLP-GF-${genUuid}`;
    }

    // 5. Idempotency Pre-Check
    let existingApp = null;
    try {
      const checkRes = await httpsRequest(
        `${supabaseUrl}/rest/v1/crm_intake_applications?tenant_id=eq.${resolvedTenantId}&source=eq.GOOGLE_FORM&source_submission_id=eq.${encodeURIComponent(submissionId)}&select=id,application_number,status,submitted_at`,
        { method: 'GET', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` } }
      );
      if (Array.isArray(checkRes.body) && checkRes.body.length > 0) {
        existingApp = checkRes.body[0];
      }
    } catch (_) {}

    if (existingApp) {
      results.push({
        success: true,
        isDuplicate: true,
        sourceSubmissionId: submissionId,
        applicationId: existingApp.id,
        applicationNumber: existingApp.application_number,
        status: existingApp.status,
        message: 'Application already received (idempotent replay)'
      });
      continue;
    }

    // Exact 29-argument payload matching archived public.submit_applicant_intake signature
    // (removes non-existent p_tenant_id & p_client_identifier; preserves p_honeypot).
    const firstName = String(raw.first_name || raw.firstName || '').trim() || (String(raw.name || raw.fullName || '').trim().split(' ')[0] || '');
    const lastName = String(raw.last_name || raw.lastName || '').trim() || (String(raw.name || raw.fullName || '').trim().split(' ').slice(1).join(' ') || '');
    if (!firstName || !lastName) {
      results.push({
        success: false,
        sourceSubmissionId: submissionId,
        error: 'INVALID_APPLICATION: Applicant first name and last name are required.'
      });
      continue;
    }

    const email = String(raw.email || raw.email_address || raw.emailAddress || '').trim().toLowerCase() || null;
    const phone = String(raw.phone || raw.phone_number || raw.phoneNumber || '').trim() || null;
    const programmeId = String(raw.programme_id || raw.programmeId || raw.course || raw.programme || '').trim() || null;

    const rpcParams = {
      p_source: 'GOOGLE_FORM',
      p_source_submission_id: submissionId,
      p_first_name: firstName,
      p_last_name: lastName,
      p_email: email,
      p_phone: phone,
      p_date_of_birth: raw.date_of_birth || raw.dateOfBirth || null,
      p_gender: raw.gender || null,
      p_marital_status: raw.marital_status || raw.maritalStatus || null,
      p_state_of_origin: raw.state_of_origin || raw.stateOfOrigin || null,
      p_nationality: raw.nationality || 'Nigerian',
      p_address: raw.address || null,
      p_programme_id: programmeId,
      p_expertise_level: raw.expertise_level || raw.expertiseLevel || null,
      p_preferred_schedule: raw.preferred_schedule || raw.preferredSchedule || null,
      p_preferred_start_date: raw.preferred_start_date || raw.preferredStartDate || null,
      p_preferred_duration: raw.preferred_duration || raw.preferredDuration || null,
      p_delivery_mode: raw.delivery_mode || raw.deliveryMode || 'IN_PERSON',
      p_sponsor_type: raw.sponsor_type || raw.sponsorType || 'Self-sponsored',
      p_sponsor_name: raw.sponsor_name || raw.sponsorName || null,
      p_sponsor_phone: raw.sponsor_phone || raw.sponsorPhone || null,
      p_sponsor_email: raw.sponsor_email || raw.sponsorEmail || null,
      p_claimed_student_number: raw.claimed_student_number || raw.claimedStudentNumber || null,
      p_employment_status: raw.employment_status || raw.employmentStatus || null,
      p_referral_source: raw.referral_source || raw.referralSource || 'Google Form',
      p_notes: raw.notes || null,
      p_agreed_tuition_fee: Number(raw.agreed_tuition_fee || raw.agreedTuitionFee || 0),
      p_consent_acknowledged: raw.consent_acknowledged !== undefined ? Boolean(raw.consent_acknowledged) : true,
      p_honeypot: raw.website_url_hp || raw.honeypot || null
    };

    const rpcAuthHeaders = authType === 'STAFF_JWT'
      ? { 'apikey': authApiKey, 'Authorization': `Bearer ${bearerToken}`, 'Content-Type': 'application/json' }
      : { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}`, 'Content-Type': 'application/json' };

    try {
      const rpcRes = await httpsRequest(
        `${supabaseUrl}/rest/v1/rpc/submit_applicant_intake`,
        {
          method: 'POST',
          headers: rpcAuthHeaders
        },
        rpcParams
      );

      if (rpcRes.status >= 200 && rpcRes.status < 300 && rpcRes.body) {
        const d = rpcRes.body;
        results.push({
          success: true,
          isDuplicate: !!d.is_replay,
          sourceSubmissionId: submissionId,
          applicationId: d.application_id,
          applicationNumber: d.application_number,
          status: d.status || 'NEW',
          identityConfidence: d.identity_confidence,
          matchedStudentId: d.matched_student_id
        });
      } else if (rpcRes.status === 409 || (rpcRes.body && String(rpcRes.body.message || '').includes('uq_intake_apps_idempotency'))) {
        const dupRes = await httpsRequest(
          `${supabaseUrl}/rest/v1/crm_intake_applications?tenant_id=eq.${resolvedTenantId}&source=eq.GOOGLE_FORM&source_submission_id=eq.${encodeURIComponent(submissionId)}&select=id,application_number,status`,
          { method: 'GET', headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` } }
        );
        if (Array.isArray(dupRes.body) && dupRes.body.length > 0) {
          results.push({
            success: true,
            isDuplicate: true,
            sourceSubmissionId: submissionId,
            applicationId: dupRes.body[0].id,
            applicationNumber: dupRes.body[0].application_number,
            status: dupRes.body[0].status,
            message: 'Application already received (idempotent collision replay)'
          });
        } else {
          results.push({
            success: false,
            sourceSubmissionId: submissionId,
            error: (rpcRes.body && (rpcRes.body.message || rpcRes.body.error)) || 'Duplicate conflict could not be reconciled'
          });
        }
      } else {
        // FAIL CLOSED (DEC-H10C-03): ZERO direct REST insertion fallback to crm_intake_applications!
        results.push({
          success: false,
          sourceSubmissionId: submissionId,
          error: (rpcRes.body && (rpcRes.body.message || rpcRes.body.error || rpcRes.body.details)) || `Intake RPC rejected submission (HTTP ${rpcRes.status})`
        });
      }
    } catch (err) {
      results.push({
        success: false,
        sourceSubmissionId: submissionId,
        error: err.message
      });
    }
  }

  const isBatch = Array.isArray(body.submissions);
  const anySuccess = results.some(r => r.success);
  const allDuplicates = anySuccess && results.every(r => r.isDuplicate);

  res.statusCode = anySuccess ? (allDuplicates ? 200 : 201) : 400;
  res.setHeader('Content-Type', 'application/json');
  return res.end(JSON.stringify(isBatch ? { success: anySuccess, count: results.length, results } : results[0]));
}
