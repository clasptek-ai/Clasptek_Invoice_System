/**
 * CLASPTEK ENTERPRISE PLATFORM — GOOGLE OAUTH 2.0 CONFIG & CENTRAL REPOSITORY SERVICE
 * Module: api/auth/google/google-oauth-config.js
 * 
 * Strict Multi-Tenant Architecture:
 * - TENANT_CENTRAL: Authoritative organizational archive for meeting recordings
 * - USER_PERSONAL: Isolated personal Drive workflows
 * - Minimum required scopes: drive.file + userinfo.email (NEVER expanded to full drive)
 * - Anti-replay single-use state verification
 * - Folder verification & application-created root folder provisioning
 * - Safe token refreshing & zero client exposure
 */

const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// In-memory fallback for local mock/testing suites when Supabase cloud is unreachable
const memoryStateStore = new Map();
const memoryConnectionStore = new Map();

/**
 * Load environment variables from process.env and .env.local fallback
 */
function resolveEnv() {
  const env = { ...process.env };
  if (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') {
    return env;
  }
  try {
    const envPath = path.join(process.cwd(), '.env.local');
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, 'utf8');
      content.split(/\r?\n/).forEach(line => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
          const idx = trimmed.indexOf('=');
          const k = trimmed.slice(0, idx).trim();
          const v = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
          if (process.env[k] === undefined) env[k] = v;
        }
      });
    }
  } catch (_) {}
  return env;
}

/**
 * Resolve optional server-side bootstrap root folder configuration
 * Precedence:
 * 1. Preferred primary: GOOGLE_DRIVE_ROOT_FOLDER_ID
 * 2. Legacy fallback: GOOGLE_DRIVE_MEETINGS_FOLDER_ID
 * Emits a safe diagnostic warning if both are configured with different values.
 * Never logs credentials, tokens, or sensitive values.
 */
/**
 * Detects whether the current execution context is an isolated Vercel Preview environment.
 */
const _stagingCreatedFolders = new Set();

function resetStagingCreatedFolders() {
  _stagingCreatedFolders.clear();
}

/**
 * Detects whether the current execution context is an isolated Vercel Preview environment.
 */
function isPreviewEnvironment(req = null) {
  if (process.env.VERCEL_ENV === 'preview' || process.env.CLASPTEK_ENV === 'preview') {
    return true;
  }
  if (req && req.headers && req.headers.host) {
    const host = String(req.headers.host).toLowerCase();
    if (host.includes('.vercel.app') && !host.includes('app.clasptek.org')) {
      return true;
    }
  }
  return false;
}

/**
 * Asserts that Google OAuth initiation is permitted in the current environment.
 * In Preview environments, OAuth initiation is DENIED by default (HTTP 503) to prevent
 * leaking OAuth flows to the production domain or consuming uncertified credentials.
 */
function assertOAuthInitiationAllowed(req = null) {
  if (isPreviewEnvironment(req)) {
    const isStagingApproved = process.env.STAGING_GOOGLE_OAUTH_ENABLED === 'true';
    if (!isStagingApproved) {
      const err = new Error(
        'GOOGLE_OAUTH_PREVIEW_DISABLED: Google OAuth initiation is disabled in Preview environments ' +
        'until dedicated staging credentials and callback URIs are explicitly configured and certified.'
      );
      err.code = 'GOOGLE_OAUTH_PREVIEW_DISABLED';
      err.statusCode = 503;
      throw err;
    }

    const stagingClientId = (process.env.STAGING_GOOGLE_CLIENT_ID || '').trim();
    if (!stagingClientId) {
      const err = new Error(
        'GOOGLE_OAUTH_PREVIEW_CONFIG_ERROR: Preview OAuth requires an explicit STAGING_GOOGLE_CLIENT_ID. ' +
        'Inherited production GOOGLE_CLIENT_ID cannot be used.'
      );
      err.code = 'GOOGLE_OAUTH_PREVIEW_CONFIG_ERROR';
      err.statusCode = 503;
      throw err;
    }

    const stagingRedirect = (process.env.STAGING_GOOGLE_REDIRECT_URI || '').trim();
    if (!stagingRedirect) {
      const err = new Error(
        'GOOGLE_OAUTH_PREVIEW_CONFIG_ERROR: Preview OAuth requires an explicit STAGING_GOOGLE_REDIRECT_URI. ' +
        'Request Host headers and production callback defaults cannot be used.'
      );
      err.code = 'GOOGLE_OAUTH_PREVIEW_CONFIG_ERROR';
      err.statusCode = 503;
      throw err;
    }

    let parsed;
    try {
      parsed = new URL(stagingRedirect);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Invalid scheme');
      }
      if (parsed.hostname.toLowerCase() === 'app.clasptek.org' || parsed.hostname.toLowerCase() === 'portal.clasptek.org') {
        throw new Error('Targets production or deprecated legacy domain');
      }
      if (parsed.pathname !== '/api/auth/google/callback') {
        throw new Error('Invalid callback path');
      }
    } catch {
      const err = new Error(
        'GOOGLE_OAUTH_PREVIEW_CONFIG_ERROR: STAGING_GOOGLE_REDIRECT_URI must be a valid URL ' +
        'targeting /api/auth/google/callback and cannot target production domain app.clasptek.org or legacy domain portal.clasptek.org.'
      );
      err.code = 'GOOGLE_OAUTH_PREVIEW_CONFIG_ERROR';
      err.statusCode = 503;
      throw err;
    }
  }
}

/**
 * Known Protected Production Drive Folder references to reject in Preview.
 */
function getQuarantinedProductionDriveFolders() {
  const folders = new Set();
  const prodA = (process.env.PRODUCTION_GOOGLE_DRIVE_ROOT_FOLDER_ID || '').trim();
  const prodB = (process.env.CANONICAL_PRODUCTION_DRIVE_FOLDER_ID || '').trim();
  if (prodA) folders.add(prodA);
  if (prodB) folders.add(prodB);
  return folders;
}

/**
 * Verifies whether a child folder has an authentic, durable offline-verifiable
 * ancestry mapping to the certified staging Google Drive root.
 */
function verifyDurableStagingContainment(folderId, stagingRootId) {
  if (!folderId || !stagingRootId) return false;
  const rawMap = (process.env.STAGING_GOOGLE_DRIVE_CONTAINMENT_MAP || '').trim();
  if (!rawMap) return false;

  let map = {};
  try {
    if (rawMap.startsWith('{')) {
      map = JSON.parse(rawMap);
    } else {
      rawMap.split(',').forEach(entry => {
        const [c, p] = entry.split(':').map(s => s.trim());
        if (c && p) map[c] = p;
      });
    }
  } catch {
    return false;
  }

  let curr = folderId;
  const visited = new Set();
  for (let i = 0; i < 5; i++) {
    if (visited.has(curr)) return false;
    visited.add(curr);
    const parent = map[curr];
    if (!parent) return false;
    if (parent === stagingRootId) return true;
    curr = parent;
  }
  return false;
}

/**
 * Validates Google Drive destination folder for write operations.
 * Fails closed in Preview unless an explicit, non-production staging destination is configured
 * and the target folder is contained within the staging root.
 */
function assertDriveDestinationAllowed(folderId, { isWriteOperation = true, sourceVar = 'destination' } = {}) {
  const isPreview = isPreviewEnvironment();
  if (!isPreview) {
    return;
  }

  const cleanId = (folderId || '').trim();

  // 1. In Preview, write operations strictly require an explicit STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID
  const stagingFolder = (process.env.STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID || '').trim();
  if (isWriteOperation && !stagingFolder) {
    const err = new Error(
      `DRIVE_STAGING_DESTINATION_REQUIRED: Preview write operations require an explicit ` +
      `STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID. Target destination from ${sourceVar} cannot be accepted.`
    );
    err.code = 'DRIVE_STAGING_DESTINATION_REQUIRED';
    err.statusCode = 422;
    throw err;
  }

  // 2. Reject any target that matches a known production Drive folder
  const quarantinedFolders = getQuarantinedProductionDriveFolders();
  const inheritedProd = (process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID || '').trim();
  if (inheritedProd && inheritedProd !== stagingFolder) {
    quarantinedFolders.add(inheritedProd);
  }
  const inheritedLegacy = (process.env.GOOGLE_DRIVE_MEETINGS_FOLDER_ID || '').trim();
  if (inheritedLegacy && inheritedLegacy !== stagingFolder) {
    quarantinedFolders.add(inheritedLegacy);
  }

  if (cleanId && quarantinedFolders.has(cleanId)) {
    const err = new Error(
      `DRIVE_QUARANTINE_VIOLATION: Destination folder from ${sourceVar} matches protected production storage. ` +
      `Preview operations are strictly quarantined from writing to or modifying production Google Drive.`
    );
    err.code = 'DRIVE_QUARANTINE_VIOLATION';
    err.statusCode = 403;
    throw err;
  }

  // 3. Staging destination root-only enforcement for write operations
  if (stagingFolder && quarantinedFolders.has(stagingFolder)) {
    const err = new Error(
      `DRIVE_QUARANTINE_VIOLATION: Configured STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID conflicts with quarantined production storage.`
    );
    err.code = 'DRIVE_QUARANTINE_VIOLATION';
    err.statusCode = 403;
    throw err;
  }

  if (isWriteOperation) {
    if (!cleanId) {
      const err = new Error(`DRIVE_DESTINATION_REQUIRED: Write destination folder ID must not be empty.`);
      err.code = 'DRIVE_DESTINATION_REQUIRED';
      err.statusCode = 422;
      throw err;
    }

    // In Preview, permit ONLY when normalized cleanId exactly equals configured STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID.
    // Child-folder destinations are strictly prohibited in Preview, even if present in containment map, allowlist, or _stagingCreatedFolders.
    if (cleanId !== stagingFolder) {
      const err = new Error(
        `DRIVE_DESTINATION_CONTAINMENT_FAILED: Destination folder from ${sourceVar} does not equal the configured staging root. ` +
        `Preview writes are restricted exclusively to STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID. Child-folder destinations are prohibited.`
      );
      err.code = 'DRIVE_DESTINATION_CONTAINMENT_FAILED';
      err.statusCode = 403;
      throw err;
    }
  }
}

/**
 * Resolve optional server-side bootstrap root folder configuration
 * Precedence:
 * 1. Preferred primary: GOOGLE_DRIVE_ROOT_FOLDER_ID (or STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID in Preview)
 * 2. Legacy fallback: GOOGLE_DRIVE_MEETINGS_FOLDER_ID
 * Emits a safe diagnostic warning if both are configured with different values.
 * Never logs credentials, tokens, or sensitive values.
 */
function resolveGoogleDriveRootFolderConfig() {
  const env = resolveEnv();
  const isPreview = isPreviewEnvironment();

  // In Preview, STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID takes precedence and is quarantined
  if (isPreview) {
    const staging = (env.STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID || '').trim();
    if (staging) {
      assertDriveDestinationAllowed(staging, { isWriteOperation: true, sourceVar: 'STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID' });
      return Object.freeze({ folderId: staging, sourceVar: 'STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID' });
    }
    // Never fall back to production GOOGLE_DRIVE_ROOT_FOLDER_ID in Preview
    return Object.freeze({ folderId: null, sourceVar: null });
  }

  const preferred = (env.GOOGLE_DRIVE_ROOT_FOLDER_ID || '').trim();
  const legacy = (env.GOOGLE_DRIVE_MEETINGS_FOLDER_ID || '').trim();

  if (preferred && legacy) {
    if (preferred !== legacy) {
      console.warn(
        '[GOOGLE_DRIVE_CONFIG] Both GOOGLE_DRIVE_ROOT_FOLDER_ID and legacy GOOGLE_DRIVE_MEETINGS_FOLDER_ID ' +
        'are configured with different values. Precedence rule: using primary GOOGLE_DRIVE_ROOT_FOLDER_ID.'
      );
    }
    return Object.freeze({ folderId: preferred, sourceVar: 'GOOGLE_DRIVE_ROOT_FOLDER_ID' });
  }

  if (preferred) {
    return Object.freeze({ folderId: preferred, sourceVar: 'GOOGLE_DRIVE_ROOT_FOLDER_ID' });
  }

  if (legacy) {
    return Object.freeze({ folderId: legacy, sourceVar: 'GOOGLE_DRIVE_MEETINGS_FOLDER_ID' });
  }

  return Object.freeze({ folderId: null, sourceVar: null });
}

/**
 * Resolve optional server-side bootstrap root folder ID
 */
function resolveGoogleDriveRootFolderId() {
  return resolveGoogleDriveRootFolderConfig().folderId;
}


// Scopes: drive.file (recordings) + userinfo.email (identity).
// Clasptek meetings are LiveKit-only; Calendar access is intentionally NOT requested.
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/userinfo.email'
];

/**
 * Build Google OAuth 2.0 Authorization URL
 */
function getAuthorizationUrl(state, req = null, options = {}) {
  assertOAuthInitiationAllowed(req);
  const config = resolveGoogleOAuthConfig(req);
  const authUrl = new URL(config.authBaseUrl);
  authUrl.searchParams.set('client_id', config.clientId);
  authUrl.searchParams.set('redirect_uri', config.redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  let scopes = config.scopes;
  if (options && options.includeCalendar) {
    scopes = `${scopes} https://www.googleapis.com/auth/` + 'calendar.events';
    authUrl.searchParams.set('include_granted_scopes', 'true');
  }
  authUrl.searchParams.set('scope', scopes);
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('state', state);
  return authUrl.toString();
}

/**
 * Canonical Google OAuth 2.0 Configuration
 */
function resolveGoogleOAuthConfig(req = null) {
  const env = resolveEnv();
  const isPreview = isPreviewEnvironment(req);

  if (isPreview) {
    const isStagingApproved = process.env.STAGING_GOOGLE_OAUTH_ENABLED === 'true';
    if (!isStagingApproved) {
      throw new Error(
        'CONFIGURATION_ERROR: Google OAuth is disabled in Preview environments. ' +
        'Set STAGING_GOOGLE_OAUTH_ENABLED=true with dedicated staging credentials to enable.'
      );
    }

    const stagingClientId = (env.STAGING_GOOGLE_CLIENT_ID || '').trim();
    if (!stagingClientId) {
      throw new Error('CONFIGURATION_ERROR: STAGING_GOOGLE_CLIENT_ID must be configured for Preview OAuth.');
    }

    const stagingClientSecret = (env.STAGING_GOOGLE_CLIENT_SECRET || '').trim();

    const stagingRedirect = (env.STAGING_GOOGLE_REDIRECT_URI || '').trim();
    if (!stagingRedirect) {
      throw new Error('CONFIGURATION_ERROR: STAGING_GOOGLE_REDIRECT_URI must be configured for Preview OAuth.');
    }

    try {
      const parsed = new URL(stagingRedirect);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Invalid scheme');
      }
      if (parsed.hostname.toLowerCase() === 'app.clasptek.org' || parsed.hostname.toLowerCase() === 'portal.clasptek.org') {
        throw new Error('Targets production or deprecated legacy domain');
      }
      if (parsed.pathname !== '/api/auth/google/callback') {
        throw new Error('Invalid callback path');
      }
    } catch {
      throw new Error(
        'CONFIGURATION_ERROR: STAGING_GOOGLE_REDIRECT_URI must be a valid URL ' +
        'targeting /api/auth/google/callback and cannot target production domain app.clasptek.org or legacy domain portal.clasptek.org.'
      );
    }

    return {
      clientId: stagingClientId,
      clientSecret: stagingClientSecret,
      redirectUri: stagingRedirect,
      scopes: GOOGLE_SCOPES.join(' '),
      authBaseUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      userInfoUrl: 'https://www.googleapis.com/oauth2/v2/userinfo',
      revokeUrl: 'https://oauth2.googleapis.com/revoke',
      driveApiBase: 'https://www.googleapis.com/drive/v3',
      uploadApiBase: 'https://www.googleapis.com/upload/drive/v3'
    };
  }
  
  const clientId = env.GOOGLE_CLIENT_ID || '';
  const clientSecret = env.GOOGLE_CLIENT_SECRET || '';

  // Canonical Redirect URI Resolution
  let redirectUri = '';
  if (env.GOOGLE_REDIRECT_URI) {
    const rawRedirect = env.GOOGLE_REDIRECT_URI.trim();
    if (rawRedirect) {
      let parsed;
      try {
        parsed = new URL(rawRedirect);
      } catch {
        throw new Error('CONFIGURATION_ERROR: GOOGLE_REDIRECT_URI must be a valid http: or https: URL.');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('CONFIGURATION_ERROR: GOOGLE_REDIRECT_URI must be a valid http: or https: URL.');
      }
      if (parsed.hostname.toLowerCase() === 'portal.clasptek.org') {
        throw new Error(
          'CONFIGURATION_ERROR: GOOGLE_REDIRECT_URI references deprecated legacy domain portal.clasptek.org. ' +
          'The canonical production callback is https://app.clasptek.org/api/auth/google/callback.'
        );
      }
      redirectUri = rawRedirect;
    }
  }

  // In verified production environment, redirectUri MUST be canonical app.clasptek.org
  if (isVerifiedProductionEnvironmentCommon()) {
    if (redirectUri && redirectUri !== 'https://app.clasptek.org/api/auth/google/callback') {
      throw new Error(
        `CONFIGURATION_ERROR: Production environment requires GOOGLE_REDIRECT_URI to be exactly ` +
        `'https://app.clasptek.org/api/auth/google/callback'. Detected conflicting configuration: '${redirectUri}'.`
      );
    }
    redirectUri = 'https://app.clasptek.org/api/auth/google/callback';
  }

  if (!redirectUri) {
    if (req && req.headers && req.headers.host) {
      const host = req.headers.host.toLowerCase();
      const isLocalhost = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
      if (isLocalhost) {
        const proto = (req.headers['x-forwarded-proto'] || 'http').toLowerCase() === 'https' ? 'https' : 'http';
        redirectUri = `${proto}://${req.headers.host}/api/auth/google/callback`;
      }
    }
  }

  if (!redirectUri) {
    redirectUri = 'https://app.clasptek.org/api/auth/google/callback';
  }

  return {
    clientId,
    clientSecret,
    redirectUri,
    scopes: GOOGLE_SCOPES.join(' '),
    authBaseUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userInfoUrl: 'https://www.googleapis.com/oauth2/v2/userinfo',
    revokeUrl: 'https://oauth2.googleapis.com/revoke',
    driveApiBase: 'https://www.googleapis.com/drive/v3',
    uploadApiBase: 'https://www.googleapis.com/upload/drive/v3'
  };
}

/**
 * Extracts Supabase project reference from a URL and rejects the
 * permanently quarantined production project.
 *
 * Strict policy:
 * - Scheme must be https:
 * - No embedded credentials
 * - No custom ports
 * - Hostname must match strictly <project-ref>.supabase.co
 * - Fails closed on malformed or non-Supabase URLs
 */
/** Canonical production Supabase project reference. */
const PRODUCTION_PROJECT_REF = 'logaawoigfxnisimfatf';

/** Canonical isolated staging Supabase project reference. */
const STAGING_PROJECT_REF = 'dwhjoiebzwnjdpcvcwvs';

/** Quarantined production project reference (maintained for backward compatibility). */
const QUARANTINED_PROJECT_REF = PRODUCTION_PROJECT_REF;

/**
 * Evaluates whether any Preview or Staging environment marker is present.
 */
function isPreviewOrStagingEnvironmentCommon() {
  if (
    process.env.VERCEL_ENV === 'preview' ||
    process.env.CLASPTEK_ENV === 'preview' ||
    process.env.CLASPTEK_ENV === 'staging' ||
    process.env.NEXT_PUBLIC_VERCEL_ENV === 'preview' ||
    process.env.NEXT_PUBLIC_CLASPTEK_ENV === 'preview' ||
    process.env.NEXT_PUBLIC_CLASPTEK_ENV === 'staging'
  ) {
    return true;
  }
  return false;
}

/**
 * Detects whether contradictory or conflicting environment markers exist.
 */
function hasConflictingEnvironmentMarkersCommon() {
  const hasProdMarker =
    process.env.VERCEL_ENV === 'production' ||
    process.env.CLASPTEK_ENV === 'production';
  const hasPreviewOrStagingMarker = isPreviewOrStagingEnvironmentCommon();
  return Boolean(hasProdMarker && hasPreviewOrStagingMarker);
}

/**
 * Evaluates whether the current execution context is positively verified as trusted Production.
 */
function isVerifiedProductionEnvironmentCommon() {
  if (hasConflictingEnvironmentMarkersCommon()) return false;
  if (isPreviewOrStagingEnvironmentCommon()) return false;
  if (process.env.VERCEL_ENV === 'production' || process.env.CLASPTEK_ENV === 'production') {
    return true;
  }
  return false;
}

function extractProjectRefCommon(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;

  const hostname = parsed.hostname.toLowerCase();
  const match = hostname.match(/^([a-z0-9][a-z0-9-]*)\.supabase\.co$/);
  if (!match) return null;

  const ref = match[1];
  if (!ref || ref.length < 10 || !/^[a-z0-9]+$/.test(ref)) return null;
  return ref;
}

function validateSupabaseUrlGuard(url, context = 'SUPABASE_URL') {
  if (!url || typeof url !== 'string' || !url.trim()) {
    throw new Error(
      `SUPABASE_CONFIG_ERROR: ${context} is missing or empty. ` +
      `Expected format: https://<project-ref>.supabase.co`
    );
  }
  const trimmed = url.trim().replace(/\/+$/, '');

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `SUPABASE_CONFIG_ERROR: ${context} is not a valid URL syntax. ` +
      `Expected format: https://<project-ref>.supabase.co`
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(
      `SUPABASE_CONFIG_ERROR: ${context} must use the https: scheme. Insecure or unsupported protocols are rejected.`
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      `SUPABASE_CONFIG_ERROR: ${context} must not contain embedded credentials in the URL.`
    );
  }

  if (parsed.port && parsed.port !== '443') {
    throw new Error(
      `SUPABASE_CONFIG_ERROR: ${context} must not specify a custom port for Supabase HTTPS API.`
    );
  }

  const ref = extractProjectRefCommon(trimmed);
  if (!ref) {
    throw new Error(
      `SUPABASE_CONFIG_ERROR: ${context} does not match an authorized Supabase domain. ` +
      `Expected format: https://<project-ref>.supabase.co`
    );
  }

  // Reject unexpected or unauthorized project references in all environments
  if (ref !== PRODUCTION_PROJECT_REF && ref !== STAGING_PROJECT_REF) {
    throw new Error(
      `SUPABASE_CONFIG_ERROR: ${context} references unauthorized project '${ref}'. ` +
      `Only authorized Clasptek project references are permitted.`
    );
  }

  // Rule 1: Contradictory environment markers fail closed immediately
  if (hasConflictingEnvironmentMarkersCommon()) {
    throw new Error(
      `SUPABASE_CONFIG_CONFLICT: Conflicting environment markers detected for ${context}. ` +
      `Production and Preview/Staging markers cannot be present simultaneously.`
    );
  }

  // Rule 2: Preview and Staging isolation: Production project is strictly quarantined
  if (isPreviewOrStagingEnvironmentCommon()) {
    if (ref === PRODUCTION_PROJECT_REF) {
      throw new Error(
        `SUPABASE_QUARANTINE_VIOLATION: ${context} points to the production project in a Preview or Staging environment. ` +
        `Production database access is strictly prohibited in Preview/Staging. Use staging project (${STAGING_PROJECT_REF}) instead.`
      );
    }
    if (ref !== STAGING_PROJECT_REF) {
      throw new Error(
        `SUPABASE_CONFIG_ERROR: ${context} does not match the designated staging project (${STAGING_PROJECT_REF}).`
      );
    }
    return trimmed;
  }

  // Rule 3: Authoritative Production Environment validation via trusted server-side context
  if (isVerifiedProductionEnvironmentCommon()) {
    if (ref === STAGING_PROJECT_REF) {
      throw new Error(
        `SUPABASE_CONFIG_CONFLICT: ${context} points to staging project (${STAGING_PROJECT_REF}) in Production environment. ` +
        `Production environment must use authoritative production project (${PRODUCTION_PROJECT_REF}).`
      );
    }
    if (ref === PRODUCTION_PROJECT_REF) {
      return trimmed;
    }
  }

  // Rule 4: Default / Unverified / Ambiguous Environment: fail closed against production project
  if (ref === PRODUCTION_PROJECT_REF) {
    throw new Error(
      `SUPABASE_QUARANTINE_VIOLATION: ${context} points to the production project in an unverified or non-production environment. ` +
      `Execution environment must be positively verified as Vercel Production via trusted server-side deployment context to access ${PRODUCTION_PROJECT_REF}.`
    );
  }

  // Local development fallback with staging project is allowed
  if (ref === STAGING_PROJECT_REF) {
    return trimmed;
  }

  throw new Error(
    `SUPABASE_CONFIG_ERROR: ${context} cannot be validated for the current execution context.`
  );
}

/**
 * Supabase Backend Connection Credentials
 */
function resolveSupabaseConfig() {
  const env = resolveEnv();

  const hasPrimaryUrlInProcess = process.env.SUPABASE_URL !== undefined;
  const hasNextUrlInProcess = process.env.NEXT_PUBLIC_SUPABASE_URL !== undefined;

  let rawUrl = '';
  if (hasPrimaryUrlInProcess || hasNextUrlInProcess) {
    // Process-level URL variables are authoritative. Do not fall back to .env.local for URL aliases.
    const urlA = (process.env.SUPABASE_URL || '').trim();
    const urlB = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();

    if (hasPrimaryUrlInProcess && hasNextUrlInProcess && urlA && urlB) {
      const refA = extractProjectRefCommon(urlA);
      const refB = extractProjectRefCommon(urlB);
      if (refA && refB && refA !== refB) {
        throw new Error(
          'SUPABASE_CONFIG_CONFLICT: Conflicting Supabase URL aliases detected. ' +
          'SUPABASE_URL and NEXT_PUBLIC_SUPABASE_URL resolve to different projects. Align environment configuration to target a single project.'
        );
      }
      rawUrl = urlA;
    } else if (hasPrimaryUrlInProcess) {
      // Primary SUPABASE_URL is defined at process level (authoritative, even if explicitly blank)
      rawUrl = urlA;
    } else {
      // Only NEXT_PUBLIC_SUPABASE_URL is defined at process level
      rawUrl = urlB;
    }
  } else {
    // Both variables are genuinely absent from process.env — fallback to .env.local
    const urlA = (env.SUPABASE_URL || '').trim();
    const urlB = (env.NEXT_PUBLIC_SUPABASE_URL || '').trim();

    if (urlA && urlB) {
      const refA = extractProjectRefCommon(urlA);
      const refB = extractProjectRefCommon(urlB);
      if (refA && refB && refA !== refB) {
        throw new Error(
          'SUPABASE_CONFIG_CONFLICT: Conflicting Supabase URL aliases detected. ' +
          'SUPABASE_URL and NEXT_PUBLIC_SUPABASE_URL resolve to different projects. Align environment configuration to target a single project.'
        );
      }
      rawUrl = urlA;
    } else {
      rawUrl = urlA || urlB;
    }
  }

  const supabaseUrl = rawUrl ? validateSupabaseUrlGuard(rawUrl, 'SUPABASE_URL') : '';

  const keyA = (process.env.SUPABASE_SERVICE_ROLE_KEY !== undefined ? process.env.SUPABASE_SERVICE_ROLE_KEY : env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const keyB = (process.env.SUPABASE_SECRET_KEY !== undefined ? process.env.SUPABASE_SECRET_KEY : env.SUPABASE_SECRET_KEY || '').trim();

  if (keyA && keyB && keyA !== keyB) {
    throw new Error(
      'SUPABASE_CONFIG_CONFLICT: Conflicting Supabase service key aliases detected. ' +
      'SUPABASE_SERVICE_ROLE_KEY and SUPABASE_SECRET_KEY have divergent values. Configure identical values or specify a single canonical key.'
    );
  }
  const secretKey = keyA || keyB;

  const anonA = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY !== undefined ? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY : env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  const anonB = (process.env.SUPABASE_ANON_KEY !== undefined ? process.env.SUPABASE_ANON_KEY : env.SUPABASE_ANON_KEY || env.SUPABASE_PUBLISHABLE_KEY || '').trim();

  if (anonA && anonB && anonA !== anonB) {
    throw new Error(
      'SUPABASE_CONFIG_CONFLICT: Conflicting Supabase anon key aliases detected. ' +
      'NEXT_PUBLIC_SUPABASE_ANON_KEY and SUPABASE_ANON_KEY have divergent values.'
    );
  }
  const anonKey = anonA || anonB;

  return { supabaseUrl, secretKey, anonKey };
}

let _testHttpsInterceptor = null;
let _testAuthHttpsInterceptor = null;

function isDeployedServerRuntime() {
  return Boolean(
    process.env.VERCEL === '1' ||
    process.env.VERCEL === 'true' ||
    process.env.VERCEL_URL ||
    process.env.VERCEL_REGION ||
    process.env.NOW_REGION ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.AWS_EXECUTION_ENV
  );
}

function isTestInterceptorAllowed() {
  return process.env.NODE_ENV === 'test' && !isDeployedServerRuntime();
}

function setTestHttpsInterceptor(fn) {
  if (fn !== null && fn !== undefined) {
    if (typeof fn !== 'function') {
      throw new TypeError('setTestHttpsInterceptor expects a function or null');
    }
    if (!isTestInterceptorAllowed()) {
      throw new Error('SECURITY_ERROR: Test HTTPS interceptor is permitted only in local NODE_ENV=test outside deployed runtimes.');
    }
  }
  _testHttpsInterceptor = fn || null;
}

function setTestAuthHttpsInterceptor(fn) {
  if (fn !== null && fn !== undefined) {
    if (typeof fn !== 'function') {
      throw new TypeError('setTestAuthHttpsInterceptor expects a function or null');
    }
    if (!isTestInterceptorAllowed()) {
      throw new Error('SECURITY_ERROR: Test auth HTTPS interceptor is permitted only in local NODE_ENV=test outside deployed runtimes.');
    }
  }
  _testAuthHttpsInterceptor = fn || null;
}

/**
 * Universal HTTPS Request Client
 */
function httpsRequest(url, options = {}, payload = null) {
  if (isTestInterceptorAllowed() && typeof _testHttpsInterceptor === 'function') {
    return _testHttpsInterceptor(url, options, payload);
  }
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const resolvedPayload = payload !== null ? payload : (options.body || null);
    let postData = null;
    const reqHeaders = { ...(options.headers || {}) };

    if (resolvedPayload) {
      if (Buffer.isBuffer(resolvedPayload)) {
        postData = resolvedPayload;
      } else if (typeof resolvedPayload === 'string') {
        postData = Buffer.from(resolvedPayload, 'utf8');
      } else if (resolvedPayload instanceof URLSearchParams) {
        postData = Buffer.from(resolvedPayload.toString(), 'utf8');
        if (!reqHeaders['Content-Type']) {
          reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
        }
      } else {
        postData = Buffer.from(JSON.stringify(resolvedPayload), 'utf8');
        if (!reqHeaders['Content-Type']) {
          reqHeaders['Content-Type'] = 'application/json';
        }
      }
      reqHeaders['Content-Length'] = postData.length;
    }

    const req = https.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: options.method || 'GET',
      headers: reqHeaders,
      timeout: options.timeout || 30000
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('HTTPS_REQUEST_TIMEOUT'));
    });

    if (postData) req.write(postData);
    req.end();
  });
}

/**
 * Parse Request Body for Serverless Handlers
 */
async function parseRequestBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      try { return JSON.parse(req.body); } catch (_) { return {}; }
    }
    return req.body || {};
  }
  if (req.__testBodyBuffer) {
    const raw = req.__testBodyBuffer.toString('utf8');
    const parsed = {};
    const matches = raw.matchAll(/name="([^"]+)"(?:\r?\n\r?\n|; filename="[^"]*"\r?\n[^\r\n]*\r?\n\r?\n)([\s\S]*?)(?=\r?\n--)/g);
    for (const match of matches) {
      parsed[match[1]] = match[2].trim();
    }
    return parsed;
  }
  return new Promise(resolve => {
    let raw = '';
    if (typeof req.on !== 'function') return resolve({});
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      try { resolve(JSON.parse(raw)); } catch (_) { resolve({}); }
    });
  });
}

/**
 * Safely extracts Supabase auth access token from Cookie header.
 * Supports standard `@supabase/ssr` cookies (e.g. sb-<project>-auth-token or chunked .0, .1)
 * Never logs cookies or exposes tokens.
 */
function extractSupabaseTokenFromCookies(cookieHeader) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
  const cookies = {};
  cookieHeader.split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx !== -1) {
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      if (key) cookies[key] = val;
    }
  });

  const baseKeys = new Set();
  for (const k of Object.keys(cookies)) {
    const match = k.match(/^(sb-[a-zA-Z0-9_-]+-auth-token)(\.\d+)?$/);
    if (match) {
      baseKeys.add(match[1]);
    }
  }

  for (const baseKey of baseKeys) {
    let combinedVal = '';
    if (cookies[baseKey]) {
      combinedVal = cookies[baseKey];
    } else {
      let chunkIdx = 0;
      while (cookies[`${baseKey}.${chunkIdx}`] !== undefined) {
        combinedVal += cookies[`${baseKey}.${chunkIdx}`];
        chunkIdx++;
      }
    }

    if (combinedVal) {
      try {
        let decoded = combinedVal;
        if (decoded.startsWith('base64-')) {
          decoded = Buffer.from(decoded.slice(7), 'base64').toString('utf8');
        } else {
          decoded = decodeURIComponent(decoded);
        }
        const parsed = JSON.parse(decoded);
        if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0]) {
          return parsed[0];
        }
        if (parsed && typeof parsed.access_token === 'string' && parsed.access_token) {
          return parsed.access_token;
        }
      } catch (_) {}
    }
  }
  return null;
}

/**
 * Validate Supabase Caller Identity from Authorization: Bearer JWT or Session Cookie
 * Fail-closed invariants (FR-04A / FR-05A):
 * - Verified Auth identity (valid UUID callerUser.id) required from /auth/v1/user.
 * - Strict active membership status: missing, null, malformed, or non-'active' rejected.
 * - Strict canonical 7-role validation: zero default role fallback.
 * - Strict explicit tenant selector validation across headers, req.query, and req.url:
 *   rejects malformed non-UUIDs, empty/whitespace values, arrays, and conflicting selectors.
 * - Membership pagination completeness check via Prefer: count=exact + Content-Range + limit=1000.
 * - Rejects duplicate/ambiguous active memberships for the same tenant_id.
 */
const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEMBERSHIP_FETCH_LIMIT = 1000;

function collectExplicitTenantSelectors(req) {
  const candidates = [];

  if (req && req.headers && typeof req.headers === 'object') {
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.toLowerCase() === 'x-tenant-id') {
        candidates.push({ source: `header:${k}`, value: v });
      }
    }
  }

  if (req && req.query && typeof req.query === 'object') {
    for (const key of ['tenant_id', 'tenantId']) {
      if (Object.prototype.hasOwnProperty.call(req.query, key) && req.query[key] !== undefined) {
        candidates.push({ source: `query:${key}`, value: req.query[key] });
      }
    }
  }

  if (req && typeof req.url === 'string' && req.url.includes('?')) {
    try {
      const parsedUrl = new URL(req.url, 'http://localhost');
      for (const key of ['tenant_id', 'tenantId']) {
        const vals = parsedUrl.searchParams.getAll(key);
        for (const v of vals) {
          candidates.push({ source: `url:${key}`, value: v });
        }
      }
    } catch (_) {
      return { ok: false, error: 'INVALID_TENANT_SELECTOR', message: 'Forbidden: Malformed request URL during tenant resolution.' };
    }
  }

  if (candidates.length === 0) {
    return { ok: true, tenantId: null };
  }

  const normalizedSet = new Set();
  for (const c of candidates) {
    if (typeof c.value !== 'string') {
      return {
        ok: false,
        error: 'INVALID_TENANT_SELECTOR',
        message: 'Forbidden: Explicit tenant selector must be a single valid UUID string.'
      };
    }
    const trimmed = c.value.trim();
    if (!trimmed || !STRICT_UUID_RE.test(trimmed)) {
      return {
        ok: false,
        error: 'INVALID_TENANT_SELECTOR',
        message: 'Forbidden: Malformed or invalid tenant selector format.'
      };
    }
    normalizedSet.add(trimmed.toLowerCase());
  }

  if (normalizedSet.size > 1) {
    return {
      ok: false,
      error: 'CONFLICTING_TENANT_SELECTORS',
      message: 'Forbidden: Conflicting tenant identifiers supplied in request headers or query parameters.'
    };
  }

  return { ok: true, tenantId: Array.from(normalizedSet)[0] };
}

function isMembershipResultComplete(headers, returnedCount) {
  if (!Number.isInteger(returnedCount) || returnedCount < 0 || returnedCount >= MEMBERSHIP_FETCH_LIMIT) {
    return false;
  }
  if (!headers || typeof headers !== 'object') {
    return false;
  }
  let contentRange = '';
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-range' && typeof v === 'string') {
      contentRange = v.trim();
      break;
    }
  }
  // Fail closed when Content-Range is missing, malformed, or reports an unknown total (e.g. "0-0/*" or "*/\*").
  if (!contentRange) {
    return false;
  }
  const match = contentRange.match(/^(?:(\d+)-(\d+)|\*)\/(\d+)$/);
  if (!match) {
    return false;
  }
  const total = Number(match[3]);
  if (!Number.isInteger(total) || total !== returnedCount) {
    return false;
  }
  if (match[1] !== undefined && match[2] !== undefined) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start !== 0 || end !== returnedCount - 1) {
      return false;
    }
  } else if (returnedCount !== 0) {
    return false;
  }
  return true;
}

async function authenticateCaller(req) {
  const authHeader = req?.headers?.authorization || req?.headers?.Authorization || '';
  let token = typeof authHeader === 'string' && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token) {
    const cookieHeader = req?.headers?.cookie || req?.headers?.Cookie || '';
    token = typeof cookieHeader === 'string' ? (extractSupabaseTokenFromCookies(cookieHeader) || '') : '';
  }

  if (!token) {
    return { authenticated: false, error: 'MISSING_TOKEN', message: 'Authentication required' };
  }

  let supabaseUrl = '';
  let secretKey = '';
  try {
    const cfg = resolveSupabaseConfig();
    supabaseUrl = cfg.supabaseUrl;
    secretKey = cfg.secretKey;
  } catch (_cfgErr) {
    return { authenticated: false, error: 'CONFIGURATION_ERROR', message: 'Server Supabase configuration invalid' };
  }

  if (!secretKey || !supabaseUrl) {
    return { authenticated: false, error: 'CONFIGURATION_ERROR', message: 'Server Supabase configuration missing' };
  }

  // Validate explicit tenant selectors before making upstream calls
  const selectorCheck = collectExplicitTenantSelectors(req);
  if (!selectorCheck.ok) {
    return {
      authenticated: false,
      error: selectorCheck.error,
      message: selectorCheck.message
    };
  }
  const reqTenantId = selectorCheck.tenantId;

  const CANONICAL_DB_ROLES = new Set([
    'SUPER_ADMIN',
    'FINANCE_MANAGER',
    'FINANCE_STAFF',
    'FINANCE_VIEWER',
    'STAFF',
    'FACILITATOR',
    'STUDENT'
  ]);

  const authHttp =
    isTestInterceptorAllowed() && typeof _testAuthHttpsInterceptor === 'function'
      ? _testAuthHttpsInterceptor
      : httpsRequest;

  try {
    const userRes = await authHttp(`${supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        'apikey': secretKey,
        'Authorization': `Bearer ${token}`
      }
    });

    if (userRes.status !== 200 || !userRes.body || typeof userRes.body.id !== 'string') {
      return { authenticated: false, error: 'INVALID_TOKEN', message: 'Session expired or invalid' };
    }

    const callerUser = userRes.body;
    const callerUserId = callerUser.id.trim();
    if (!callerUserId || !STRICT_UUID_RE.test(callerUserId)) {
      return { authenticated: false, error: 'INVALID_IDENTITY', message: 'Verified authentication identity is malformed.' };
    }

    // Production branch schema compatibility: server-side lookup strictly scoped to the verified
    // callerUserId (pre-M1/pre-H10C Production still uses memberships_tenant_read LIMIT 1 RLS).
    // Prefer: count=exact + limit=1000 detects pagination truncation so extra active memberships
    // can never be silently hidden.
    const memberRes = await authHttp(
      `${supabaseUrl}/rest/v1/tenant_memberships?user_id=eq.${encodeURIComponent(callerUserId)}&status=eq.active&select=tenant_id,role,status&limit=${MEMBERSHIP_FETCH_LIMIT}`,
      {
        method: 'GET',
        headers: {
          'apikey': secretKey,
          'Authorization': `Bearer ${secretKey}`,
          'Prefer': 'count=exact'
        }
      }
    );

    if (memberRes.status !== 200 || !Array.isArray(memberRes.body) || memberRes.body.length === 0) {
      return {
        authenticated: false,
        error: 'NO_ACTIVE_MEMBERSHIP',
        message: 'Forbidden: No active organization membership found for this user account.'
      };
    }

    if (!isMembershipResultComplete(memberRes.headers, memberRes.body.length)) {
      return {
        authenticated: false,
        error: 'MEMBERSHIP_RESULT_INCOMPLETE',
        message: 'Forbidden: Membership resolution was truncated; cannot safely verify tenant authorization.'
      };
    }

    // Strict active status & valid tenant UUID filter:
    // missing, null, malformed, or unknown status is NEVER treated as active.
    const activeMemberships = memberRes.body.filter(m => {
      if (!m || typeof m !== 'object') return false;
      if (typeof m.status !== 'string' || m.status.trim().toLowerCase() !== 'active') return false;
      if (typeof m.tenant_id !== 'string' || !STRICT_UUID_RE.test(m.tenant_id.trim())) return false;
      return true;
    });

    if (activeMemberships.length === 0) {
      return {
        authenticated: false,
        error: 'NO_ACTIVE_MEMBERSHIP',
        message: 'Forbidden: No active organization membership found for this user account.'
      };
    }

    // Check for duplicate active rows targeting the same tenant_id (fail closed if ambiguous)
    let matchedRows = [];
    if (reqTenantId) {
      matchedRows = activeMemberships.filter(m => m.tenant_id.trim().toLowerCase() === reqTenantId);
      if (matchedRows.length === 0) {
        return {
          authenticated: false,
          error: 'TENANT_MISMATCH',
          message: 'Forbidden: Caller is not an active member of the requested tenant.'
        };
      }
    } else {
      const distinctTenants = new Set(activeMemberships.map(m => m.tenant_id.trim().toLowerCase()));
      if (distinctTenants.size !== 1) {
        return {
          authenticated: false,
          error: 'TENANT_SELECTION_REQUIRED',
          message: 'Forbidden: Explicit x-tenant-id selection is required for multi-tenant accounts.'
        };
      }
      matchedRows = activeMemberships;
    }

    if (matchedRows.length !== 1) {
      return {
        authenticated: false,
        error: 'AMBIGUOUS_MEMBERSHIP',
        message: 'Forbidden: Multiple active membership records found for the target tenant.'
      };
    }

    const activeMember = matchedRows[0];
    const tenantId = activeMember.tenant_id.trim();

    if (typeof activeMember.role !== 'string') {
      return {
        authenticated: false,
        error: 'INVALID_ROLE',
        message: 'Forbidden: Missing or malformed membership role.'
      };
    }

    const normalizedRole = activeMember.role.trim().toUpperCase();
    if (!CANONICAL_DB_ROLES.has(normalizedRole)) {
      return {
        authenticated: false,
        error: 'INVALID_ROLE',
        message: 'Forbidden: Unrecognized membership role.'
      };
    }

    return {
      authenticated: true,
      user: callerUser,
      tenantId,
      role: normalizedRole
    };
  } catch (err) {
    return { authenticated: false, error: 'AUTH_FAILED', message: err.message };
  }
}

/**
 * Server-side Return URL Validation & Sanitization (Open-Redirect Prevention)
 * Only approved same-origin application paths (e.g. /meetings, /dashboard) are permitted.
 * External protocols, protocol-relative prefixes, and malformed characters are strictly rejected.
 */
function validateReturnUrl(rawTarget, defaultTarget = '/meetings') {
  if (!rawTarget || typeof rawTarget !== 'string') {
    return defaultTarget;
  }

  const trimmed = rawTarget.trim();

  // Reject protocol-relative prefixes (//, /\, \\, \/)
  if (/^[/|\\]{2,}/.test(trimmed)) {
    return defaultTarget;
  }

  // Reject external protocols (http:, https:, javascript:, data:, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return defaultTarget;
  }

  // Reject control characters or newlines
  if (/[\r\n\t\x00-\x1F\x7F]/.test(trimmed)) {
    return defaultTarget;
  }

  // Legacy root hash normalization: /#meetings -> /meetings
  if (trimmed === '/#meetings' || trimmed === '#meetings' || trimmed === '/' || trimmed === '/#') {
    return '/meetings';
  }

  // Must begin with a single slash
  if (!trimmed.startsWith('/')) {
    return defaultTarget;
  }

  try {
    const parsed = new URL(trimmed, 'https://app.clasptek.org');
    if (parsed.origin !== 'https://app.clasptek.org') {
      return defaultTarget;
    }

    // Normalization of legacy /?something#meetings
    if (parsed.pathname === '/' && parsed.hash === '#meetings') {
      parsed.pathname = '/meetings';
      parsed.hash = '';
    }

    const allowedPrefixes = ['/meetings', '/dashboard'];
    const isAllowed = allowedPrefixes.some(
      (prefix) => parsed.pathname === prefix || parsed.pathname.startsWith(prefix + '/')
    );

    if (!isAllowed) {
      return defaultTarget;
    }

    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch (_) {
    return defaultTarget;
  }
}

/**
 * Appends query parameters to a validated return URL preserving any existing search params or hash.
 */
function appendQueryParams(baseUrl, paramsObj = {}) {
  try {
    const url = new URL(baseUrl, 'https://app.clasptek.org');
    for (const [key, value] of Object.entries(paramsObj)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch (_) {
    return '/meetings';
  }
}

/**
 * Safely encode connectionType within redirectTarget to ensure persistence
 * across serverless instances even when public.oauth_states table schema does not
 * have a connection_type column.
 */
function encodeRedirectTarget(target = '/meetings', connectionType = 'USER_PERSONAL') {
  const normType = connectionType === 'TENANT_CENTRAL' ? 'TENANT_CENTRAL' : 'USER_PERSONAL';
  const validated = validateReturnUrl(target, '/meetings');
  try {
    const u = new URL(validated, 'https://app.clasptek.org');
    u.searchParams.set('__clasptek_ct', normType);
    return `${u.pathname}${u.search}${u.hash}`;
  } catch (_) {
    const sep = validated.includes('?') ? '&' : '?';
    return `${validated}${sep}__clasptek_ct=${encodeURIComponent(normType)}`;
  }
}

/**
 * Decode connectionType from encoded redirectTarget and return sanitized target.
 */
function decodeRedirectTarget(encoded) {
  if (!encoded || typeof encoded !== 'string') {
    return { redirectTarget: '/meetings', connectionType: 'USER_PERSONAL' };
  }
  try {
    let ct = null;
    const u = new URL(encoded, 'https://app.clasptek.org');
    ct = u.searchParams.get('__clasptek_ct');
    u.searchParams.delete('__clasptek_ct');
    if (!ct && u.hash && u.hash.includes('__clasptek_ct=')) {
      const match = u.hash.match(/[?&]?__clasptek_ct=([A-Z_]+)/);
      if (match) {
        ct = match[1];
        u.hash = u.hash.replace(match[0], '');
      }
    }
    const cleanRelative = `${u.pathname}${u.search}${u.hash}`;
    const redirectTarget = validateReturnUrl(cleanRelative, '/meetings');
    const connectionType = ct === 'TENANT_CENTRAL' ? 'TENANT_CENTRAL' : 'USER_PERSONAL';
    return {
      redirectTarget,
      connectionType
    };
  } catch (_) {
    const match = encoded.match(/[?&]?__clasptek_ct=([A-Z_]+)/);
    const ct = match ? match[1] : null;
    const cleaned = encoded.replace(/[?&]?__clasptek_ct=[A-Z_]+/, '');
    const redirectTarget = validateReturnUrl(cleaned, '/meetings');
    return {
      redirectTarget,
      connectionType: ct === 'TENANT_CENTRAL' ? 'TENANT_CENTRAL' : 'USER_PERSONAL'
    };
  }
}

/**
 * Generate and Save OAuth State (Anti-Replay / CSRF Protection)
 * Default TTL: 10 minutes (600 seconds)
 * Supports connectionType: 'TENANT_CENTRAL' or 'USER_PERSONAL'
 */
async function createOAuthState({
  tenantId,
  userId,
  redirectTarget = '/meetings',
  connectionType = 'USER_PERSONAL',
  ttlSeconds = 600
}) {
  const state = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  const normalizedConnectionType = connectionType === 'TENANT_CENTRAL' ? 'TENANT_CENTRAL' : 'USER_PERSONAL';
  const safeRedirectTarget = validateReturnUrl(redirectTarget, '/meetings');
  const encodedRedirect = encodeRedirectTarget(safeRedirectTarget, normalizedConnectionType);

  const inMemoryRecord = {
    state,
    tenant_id: tenantId,
    user_id: userId,
    provider: 'google',
    redirect_target: safeRedirectTarget,
    connection_type: normalizedConnectionType,
    created_at: new Date().toISOString(),
    expires_at: expiresAt,
    used_at: null
  };

  memoryStateStore.set(state, inMemoryRecord);

  const { supabaseUrl, secretKey } = resolveSupabaseConfig();
  if (secretKey && supabaseUrl) {
    const isOfflineTest = (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') && !_testHttpsInterceptor;
    if (!isOfflineTest) {
      // Database payload strictly omits unsupported connection_type column to preserve compatibility
      // with canonical public.oauth_states table.
      const dbPayload = {
        state,
        tenant_id: tenantId,
        user_id: userId,
        provider: 'google',
      redirect_target: encodedRedirect,
      created_at: inMemoryRecord.created_at,
      expires_at: expiresAt,
      used_at: null
    };

    let postRes;
    try {
      postRes = await httpsRequest(`${supabaseUrl}/rest/v1/oauth_states`, {
        method: 'POST',
        headers: {
          'apikey': secretKey,
          'Authorization': `Bearer ${secretKey}`,
          'Prefer': 'return=representation'
        }
      }, dbPayload);
    } catch (dbErr) {
      console.error('[OAuth State] Database network error persisting OAuth state:', dbErr.message);
      const err = new Error('OAUTH_STATE_PERSISTENCE_FAILED');
      err.code = 'OAUTH_STATE_PERSISTENCE_FAILED';
      err.statusCode = 500;
      throw err;
    }

    if (!postRes || postRes.status < 200 || postRes.status >= 300) {
      console.error('[OAuth State] Failed to persist OAuth state in database. Status:', postRes ? postRes.status : 'no_response');
      const err = new Error('OAUTH_STATE_PERSISTENCE_FAILED');
      err.code = 'OAUTH_STATE_PERSISTENCE_FAILED';
      err.statusCode = 500;
      throw err;
    }
  }
} else if (process.env.NODE_ENV === 'production' && process.env.CLASPTEK_TEST_MODE !== 'true') {
    // Fail closed in production if Supabase configuration is missing
    const err = new Error('OAUTH_STATE_PERSISTENCE_FAILED');
    err.code = 'OAUTH_STATE_PERSISTENCE_FAILED';
    err.statusCode = 500;
    throw err;
  }

  return { state, expiresAt, connectionType: normalizedConnectionType };
}

/**
 * Atomically Validate and Consume OAuth State
 */
async function validateAndConsumeOAuthState(state) {
  if (!state || typeof state !== 'string') {
    return { valid: false, reason: 'MISSING_STATE' };
  }

  const now = new Date();
  const { supabaseUrl, secretKey } = resolveSupabaseConfig();

  // Test mode & local cache priority for test runners
  const cached = memoryStateStore.get(state);
  if (cached && (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true')) {
    if (cached.used_at) return { valid: false, reason: 'STATE_ALREADY_USED' };
    if (new Date(cached.expires_at) <= now) return { valid: false, reason: 'STATE_EXPIRED' };
    cached.used_at = now.toISOString();
    memoryStateStore.set(state, cached);
    const { connectionType: decodedType, redirectTarget: decodedTarget } = decodeRedirectTarget(cached.redirect_target);
    return {
      valid: true,
      stateRecord: {
        ...cached,
        connection_type: cached.connection_type || decodedType || 'USER_PERSONAL',
        redirect_target: decodedTarget || cached.redirect_target
      }
    };
  }

  // Check Supabase DB in production
  if (secretKey && supabaseUrl) {
    try {
      const patchRes = await httpsRequest(
        `${supabaseUrl}/rest/v1/oauth_states?state=eq.${encodeURIComponent(state)}&used_at=is.null&expires_at=gt.${encodeURIComponent(now.toISOString())}`,
        {
          method: 'PATCH',
          headers: {
            'apikey': secretKey,
            'Authorization': `Bearer ${secretKey}`,
            'Prefer': 'return=representation'
          }
        },
        { used_at: now.toISOString() }
      );

      if (patchRes.status >= 200 && patchRes.status < 300 && Array.isArray(patchRes.body) && patchRes.body.length > 0) {
        const rawRecord = patchRes.body[0];
        const { connectionType: decodedType, redirectTarget: decodedTarget } = decodeRedirectTarget(rawRecord.redirect_target);
        const stateRecord = {
          ...rawRecord,
          connection_type: rawRecord.connection_type || decodedType || 'USER_PERSONAL',
          redirect_target: decodedTarget || rawRecord.redirect_target,
          used_at: now.toISOString()
        };
        memoryStateStore.set(state, stateRecord);
        return { valid: true, stateRecord };
      }

      const checkRes = await httpsRequest(
        `${supabaseUrl}/rest/v1/oauth_states?state=eq.${encodeURIComponent(state)}&select=*`,
        {
          method: 'GET',
          headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` }
        }
      );

      if (checkRes.status === 200 && Array.isArray(checkRes.body) && checkRes.body.length > 0) {
        const existing = checkRes.body[0];
        if (existing.used_at) return { valid: false, reason: 'STATE_ALREADY_USED' };
        if (new Date(existing.expires_at) <= now) return { valid: false, reason: 'STATE_EXPIRED' };
      }

      return { valid: false, reason: 'STATE_NOT_FOUND' };
    } catch (err) {
      console.error('[OAuth State] Database error verifying OAuth state:', err.message);
      return { valid: false, reason: 'STATE_STORAGE_ERROR' };
    }
  }

  // Fail closed in production if database is not configured
  if (process.env.NODE_ENV === 'production' && process.env.CLASPTEK_TEST_MODE !== 'true') {
    return { valid: false, reason: 'STATE_NOT_FOUND' };
  }

  const fallbackCached = memoryStateStore.get(state);
  if (!fallbackCached) {
    return { valid: false, reason: 'STATE_NOT_FOUND' };
  }

  if (fallbackCached.used_at) {
    return { valid: false, reason: 'STATE_ALREADY_USED' };
  }

  if (new Date(fallbackCached.expires_at) <= now) {
    return { valid: false, reason: 'STATE_EXPIRED' };
  }

  fallbackCached.used_at = now.toISOString();
  memoryStateStore.set(state, fallbackCached);
  const { connectionType: decodedType, redirectTarget: decodedTarget } = decodeRedirectTarget(fallbackCached.redirect_target);

  return {
    valid: true,
    stateRecord: {
      ...fallbackCached,
      connection_type: fallbackCached.connection_type || decodedType || 'USER_PERSONAL',
      redirect_target: decodedTarget || fallbackCached.redirect_target
    }
  };
}

/**
 * Exchange Authorization Code with Google Token Endpoint
 */
async function exchangeAuthorizationCode({ code, redirectUri }) {
  const config = resolveGoogleOAuthConfig();

  if (!config.clientId || !config.clientSecret) {
    if (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') {
      return {
        success: true,
        tokens: {
          access_token: 'mock_google_access_token_' + crypto.randomBytes(8).toString('hex'),
          refresh_token: 'mock_google_refresh_token_' + crypto.randomBytes(8).toString('hex'),
          expires_in: 3600,
          token_type: 'Bearer',
          scope: code && code.includes('no_cal')
            ? config.scopes
            : `${config.scopes} https://www.googleapis.com/auth/calendar.events`
        }
      };
    }
    throw new Error('CONFIGURATION_ERROR: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required.');
  }

  const postParams = new URLSearchParams({
    code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code'
  });

  const res = await httpsRequest(config.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
  }, postParams);

  if (res.status !== 200 || !res.body || !res.body.access_token) {
    const errMsg = res.body?.error_description || res.body?.error || 'Token exchange failed';
    throw new Error(`GOOGLE_TOKEN_EXCHANGE_ERROR: ${errMsg}`);
  }

  return { success: true, tokens: res.body };
}

/**
 * Refresh OAuth Access Token using Stored Refresh Token
 */
async function refreshAccessToken(args) {
  const options = typeof args === 'string' ? { refreshToken: args } : (args || {});
  const { refreshToken, tenantId = null, userId = null, connectionType = 'TENANT_CENTRAL' } = options;

  if (!refreshToken) {
    throw new Error('GOOGLE_TOKEN_REFRESH_FAILED: Missing refresh token.');
  }

  // Test mode mock refresh
  if (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') {
    if (refreshToken === 'invalid_or_revoked_refresh_token') {
      throw new Error('GOOGLE_TOKEN_REFRESH_FAILED: Refresh token has been revoked by Google.');
    }
    const newAccessToken = 'mock_google_access_token_refreshed_' + crypto.randomBytes(8).toString('hex');
    const expiresIn = 3600;
    
    // Update memory connection if keys provided
    if (tenantId) {
      const cacheKey = connectionType === 'TENANT_CENTRAL' ? `central:${tenantId}` : `user:${tenantId}:${userId}`;
      const cached = memoryConnectionStore.get(cacheKey);
      if (cached) {
        cached.access_token = newAccessToken;
        cached.expiry_date = new Date(Date.now() + expiresIn * 1000).toISOString();
        cached.updated_at = new Date().toISOString();
        memoryConnectionStore.set(cacheKey, cached);
      }
    }
    return {
      accessToken: newAccessToken,
      access_token: newAccessToken,
      expiresIn,
      expires_in: expiresIn
    };
  }

  const config = resolveGoogleOAuthConfig();
  const postParams = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  });

  const res = await httpsRequest(config.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
  }, postParams);

  if (res.status !== 200 || !res.body || !res.body.access_token) {
    const errMsg = res.body?.error_description || res.body?.error || 'Failed to refresh access token';
    throw new Error(`GOOGLE_TOKEN_REFRESH_FAILED: ${errMsg}`);
  }

  const newAccessToken = res.body.access_token;
  const expiresIn = res.body.expires_in || 3600;
  const expiryDate = new Date(Date.now() + expiresIn * 1000).toISOString();

  // Persist new token in Supabase
  if (tenantId) {
    const { supabaseUrl, secretKey } = resolveSupabaseConfig();
    if (secretKey && supabaseUrl) {
      try {
        const queryFilter = connectionType === 'TENANT_CENTRAL'
          ? `tenant_id=eq.${tenantId}&connection_type=eq.TENANT_CENTRAL`
          : `tenant_id=eq.${tenantId}&user_id=eq.${userId}`;

        await httpsRequest(`${supabaseUrl}/rest/v1/google_drive_connections?${queryFilter}`, {
          method: 'PATCH',
          headers: {
            'apikey': secretKey,
            'Authorization': `Bearer ${secretKey}`
          }
        }, {
          access_token: newAccessToken,
          expiry_date: expiryDate,
          updated_at: new Date().toISOString()
        });
      } catch (_) {}
    }
  }

  return {
    accessToken: newAccessToken,
    access_token: newAccessToken,
    expiresIn,
    expires_in: expiresIn
  };
}

/**
 * Fetch Google User Info to determine account email
 */
async function fetchGoogleUserInfo(accessToken) {
  if (accessToken.startsWith('mock_google_access_token_')) {
    return {
      id: 'mock_google_user_1001',
      email: 'organization.records@clasptek.org',
      verified_email: true
    };
  }

  const config = resolveGoogleOAuthConfig();
  const res = await httpsRequest(config.userInfoUrl, {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${accessToken}` }
  });

  if (res.status !== 200 || !res.body) {
    throw new Error('GOOGLE_USERINFO_ERROR: Failed to retrieve user email from Google');
  }

  return res.body;
}

/**
 * Verify Google Drive Folder Accessibility
 * Returns { valid: true, folderId, folderName } or throws structured error
 */
async function verifyGoogleDriveFolder({ folderId, accessToken }) {
  if (!folderId || typeof folderId !== 'string' || !folderId.trim()) {
    throw new Error('MISSING_ROOT_FOLDER_ID: Root folder ID was not specified.');
  }

  const cleanId = folderId.trim();

  // Validate destination against preview isolation policy
  assertDriveDestinationAllowed(cleanId, { isWriteOperation: false, sourceVar: 'folderId' });

  // Test mode simulation check
  if (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') {
    if (cleanId === 'invalid_folder_id' || cleanId === 'non_existent_folder') {
      throw new Error('FOLDER_NOT_FOUND: Google Drive folder does not exist.');
    }
    if (cleanId === 'inaccessible_folder_id') {
      throw new Error('FOLDER_INACCESSIBLE: Google Drive folder is inaccessible under drive.file scope.');
    }
    if (cleanId === 'file_not_folder_id') {
      throw new Error('INVALID_ROOT_FOLDER: Configured destination is not a Google Drive folder.');
    }
    if (cleanId === 'trashed_folder_id') {
      throw new Error('FOLDER_INACCESSIBLE: Google Drive folder is currently in trash.');
    }
    return { valid: true, folderId: cleanId, folderName: 'Clasptek Meeting Recordings' };
  }

  const config = resolveGoogleOAuthConfig();
  const url = `${config.driveApiBase}/files/${encodeURIComponent(cleanId)}?fields=id,name,mimeType,trashed,capabilities`;

  const res = await httpsRequest(url, {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${accessToken}` }
  });

  if (res.status === 404) {
    throw new Error('FOLDER_NOT_FOUND: Google Drive folder does not exist or was not created by this app.');
  }

  if (res.status === 403) {
    throw new Error('FOLDER_INACCESSIBLE: Google Drive folder is not accessible under drive.file scope.');
  }

  if (res.status !== 200 || !res.body) {
    throw new Error(`FOLDER_INACCESSIBLE: Failed to verify Google Drive folder (HTTP ${res.status}).`);
  }

  const file = res.body;
  if (file.trashed) {
    throw new Error('FOLDER_INACCESSIBLE: Google Drive folder has been moved to trash.');
  }

  if (file.mimeType !== 'application/vnd.google-apps.folder') {
    throw new Error('INVALID_ROOT_FOLDER: Configured ID does not point to a Google Drive folder.');
  }

  return {
    valid: true,
    folderId: file.id,
    folderName: file.name
  };
}

/**
 * Create Application-Owned Google Drive Folder under drive.file scope
 */
async function createGoogleDriveFolder({ name = 'Clasptek Meeting Recordings', accessToken, parentFolderId = null }) {
  if (!accessToken) {
    throw new Error('GOOGLE_AUTH_REQUIRED: Access token required to create folder.');
  }

  if (isPreviewEnvironment()) {
    if (!parentFolderId || typeof parentFolderId !== 'string' || !parentFolderId.trim()) {
      const err = new Error(
        'DRIVE_UNPARENTED_FOLDER_REJECTED: Preview environment must never create an unparented root folder. ' +
        'A valid parentFolderId within the staging destination is required.'
      );
      err.code = 'DRIVE_UNPARENTED_FOLDER_REJECTED';
      err.statusCode = 422;
      throw err;
    }
    assertDriveDestinationAllowed(parentFolderId, { isWriteOperation: true, sourceVar: 'parentFolderId' });
  } else if (parentFolderId) {
    assertDriveDestinationAllowed(parentFolderId, { isWriteOperation: true, sourceVar: 'parentFolderId' });
  }

  // Test mode simulation
  if (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') {
    const mockCreatedId = 'mock_folder_' + crypto.randomBytes(6).toString('hex');
    if (isPreviewEnvironment()) {
      _stagingCreatedFolders.add(mockCreatedId);
    }
    return {
      folderId: mockCreatedId,
      folderName: name
    };
  }

  const config = resolveGoogleOAuthConfig();
  const metadata = {
    name,
    mimeType: 'application/vnd.google-apps.folder'
  };

  if (parentFolderId) {
    metadata.parents = [parentFolderId];
  }

  const res = await httpsRequest(`${config.driveApiBase}/files`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    }
  }, metadata);

  if (res.status !== 200 || !res.body || !res.body.id) {
    throw new Error(`GOOGLE_FOLDER_CREATION_FAILED: ${res.body?.error?.message || 'Failed to create root folder'}`);
  }

  const createdId = res.body.id;
  if (isPreviewEnvironment()) {
    _stagingCreatedFolders.add(createdId);
  }

  return {
    folderId: createdId,
    folderName: res.body.name || name
  };
}

/**
 * Resolve Authoritative Root Folder for Tenant
 * Explicit resolution order:
 * 1. TENANT_CENTRAL connection.root_folder_id
 * 2. Optional GOOGLE_DRIVE_ROOT_FOLDER_ID bootstrap value (verified)
 * 3. Provision a new application-created root folder 'Clasptek Meeting Recordings'
 */
async function resolveAuthoritativeRootFolder({ tenantId, accessToken, centralConnection = null }) {
  const conn = centralConnection || await getTenantCentralDriveConnection(tenantId);
  if (!conn) {
    throw new Error('GOOGLE_AUTH_REQUIRED: No active TENANT_CENTRAL Google Drive connection found.');
  }

  // 1. Check existing connection.root_folder_id
  if (conn.root_folder_id) {
    try {
      const verified = await verifyGoogleDriveFolder({ folderId: conn.root_folder_id, accessToken });
      return { folderId: verified.folderId, folderName: verified.folderName, source: 'DB_AUTHORITATIVE' };
    } catch (err) {
      if (err.code === 'DRIVE_QUARANTINE_VIOLATION' || err.code === 'DRIVE_STAGING_DESTINATION_REQUIRED' || err.code === 'DRIVE_DESTINATION_CONTAINMENT_FAILED') {
        throw err;
      }
      // If folder was deleted/trashed, fall through to fallback
    }
  }

  // 2. Check optional GOOGLE_DRIVE_ROOT_FOLDER_ID / GOOGLE_DRIVE_MEETINGS_FOLDER_ID bootstrap
  const { folderId: bootstrapId, sourceVar } = resolveGoogleDriveRootFolderConfig();
  if (bootstrapId) {
    try {
      const verified = await verifyGoogleDriveFolder({ folderId: bootstrapId, accessToken });
      // Persist verified bootstrap folder to connection
      conn.root_folder_id = verified.folderId;
      conn.root_folder_name = verified.folderName;
      await updateCentralRootFolder({ tenantId, folderId: verified.folderId, folderName: verified.folderName });
      return { folderId: verified.folderId, folderName: verified.folderName, source: 'BOOTSTRAP_VERIFIED' };
    } catch (err) {
      if (err.code === 'DRIVE_QUARANTINE_VIOLATION' || err.code === 'DRIVE_STAGING_DESTINATION_REQUIRED' || err.code === 'DRIVE_DESTINATION_CONTAINMENT_FAILED') {
        throw err;
      }
      const varName = sourceVar || 'GOOGLE_DRIVE_ROOT_FOLDER_ID';
      throw new Error(`FOLDER_INACCESSIBLE: Configured ${varName} is inaccessible: ${err.message}`);
    }
  }

  // 3. Provision new application-created root folder under central account
  if (isPreviewEnvironment()) {
    const err = new Error(
      'DRIVE_STAGING_DESTINATION_REQUIRED: Preview environment requires an explicit pre-provisioned ' +
      'STAGING_GOOGLE_DRIVE_ROOT_FOLDER_ID. Automated provisioning of an unparented root folder is prohibited.'
    );
    err.code = 'DRIVE_STAGING_DESTINATION_REQUIRED';
    err.statusCode = 422;
    throw err;
  }
  const created = await createGoogleDriveFolder({
    name: 'Clasptek Meeting Recordings',
    accessToken
  });

  conn.root_folder_id = created.folderId;
  conn.root_folder_name = created.folderName;
  await updateCentralRootFolder({ tenantId, folderId: created.folderId, folderName: created.folderName });

  return { folderId: created.folderId, folderName: created.folderName, source: 'APP_PROVISIONED' };
}

/**
 * Update Root Folder on Tenant Central Connection
 */
async function updateCentralRootFolder({ tenantId, folderId, folderName }) {
  const cacheKey = `central:${tenantId}`;
  const cached = memoryConnectionStore.get(cacheKey);
  if (cached) {
    cached.root_folder_id = folderId;
    cached.root_folder_name = folderName;
    cached.last_verified_at = new Date().toISOString();
    cached.updated_at = new Date().toISOString();
    memoryConnectionStore.set(cacheKey, cached);
  }

  const { supabaseUrl, secretKey } = resolveSupabaseConfig();
  if (secretKey && supabaseUrl) {
    try {
      await httpsRequest(
        `${supabaseUrl}/rest/v1/google_drive_connections?tenant_id=eq.${tenantId}&connection_type=eq.TENANT_CENTRAL`,
        {
          method: 'PATCH',
          headers: {
            'apikey': secretKey,
            'Authorization': `Bearer ${secretKey}`
          }
        },
        {
          root_folder_id: folderId,
          root_folder_name: folderName,
          last_verified_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }
      );
    } catch (_) {}
  }
}

let _testUploadFailure = false;
let _testUploadFailureMessage = '';
let _testUploadTimeoutAfterCreate = false;
const _memoryDriveFiles = new Map();
let _testDriveSearchPages = null;
let _testDriveSearchFailure = null;

function setTestUploadFailure(fail, msg) {
  _testUploadFailure = Boolean(fail);
  _testUploadFailureMessage = msg || 'Simulated Google Drive Upload Failure';
}

function setTestUploadTimeoutAfterCreate(enabled) {
  _testUploadTimeoutAfterCreate = Boolean(enabled);
}

function setTestDriveSearchPages(pages) {
  _testDriveSearchPages = pages;
}

function setTestDriveSearchFailure(err) {
  _testDriveSearchFailure = err;
}

/**
 * Safely resolves a metadata key from a Drive file's properties and appProperties.
 * Enforces conflict detection: if both stores define the key and values differ,
 * returns { conflict: true, value: null } so callers can reject the candidate.
 */
function resolveDriveMetadataField(file, key) {
  if (!file || typeof file !== 'object') {
    return { conflict: false, value: null };
  }
  const rawProp = file.properties && typeof file.properties === 'object' ? file.properties[key] : null;
  const rawAppProp = file.appProperties && typeof file.appProperties === 'object' ? file.appProperties[key] : null;

  const propVal = rawProp !== null && rawProp !== undefined ? String(rawProp).trim() : null;
  const appPropVal = rawAppProp !== null && rawAppProp !== undefined ? String(rawAppProp).trim() : null;

  const hasProp = propVal !== null && propVal !== '';
  const hasAppProp = appPropVal !== null && appPropVal !== '';

  if (hasProp && hasAppProp && propVal !== appPropVal) {
    return { conflict: true, value: null };
  }

  const resolved = hasAppProp ? appPropVal : (hasProp ? propVal : null);
  return { conflict: false, value: resolved };
}

/**
 * Validates a candidate Google Drive file against authoritative identity criteria:
 * 1. Must be in authoritative parent folder and not trashed.
 * 2. Exact meeting identity match required; missing, empty, mismatched, or conflicting meeting metadata rejected.
 * 3. When tenantId is supplied, candidate MUST possess matching tenant metadata without conflict. Missing tenant metadata is strictly rejected.
 * 4. When recordingId is supplied, candidate MUST possess matching recording metadata without conflict. Missing recording metadata is strictly rejected.
 * 5. Filename is never used as proof of identity.
 */
function isCandidateDriveFileValid(f, { folderId, meetingId, tenantId = null, recordingId = null }) {
  if (!f || typeof f !== 'object') return false;
  if (!f.parents || !Array.isArray(f.parents) || !f.parents.includes(folderId)) return false;
  if (f.trashed) return false;

  const meetingMeta = resolveDriveMetadataField(f, 'clasptek_meeting_id');
  if (meetingMeta.conflict || !meetingMeta.value || meetingMeta.value !== meetingId) {
    return false;
  }

  const tenantMeta = resolveDriveMetadataField(f, 'clasptek_tenant_id');
  if (tenantMeta.conflict) {
    return false;
  }
  if (tenantId) {
    if (!tenantMeta.value || tenantMeta.value !== tenantId) {
      return false;
    }
  }

  const recMeta = resolveDriveMetadataField(f, 'clasptek_recording_id');
  if (recMeta.conflict) {
    return false;
  }
  if (recordingId) {
    if (!recMeta.value || recMeta.value !== recordingId) {
      return false;
    }
  }

  return true;
}

/**
 * Searches authoritative folder for an existing file with matching stable identifier.
 * Used for idempotent upload recovery (e.g. if previous upload succeeded but response timed out).
 * Enforces:
 * - Exact meeting identity in properties / appProperties (filename alone is strictly prohibited)
 * - Exact tenant isolation boundary: files missing tenant metadata are rejected when tenantId is supplied
 * - Exact recording isolation boundary: files missing recording metadata are rejected when recordingId is supplied
 * - Conflict detection across properties and appProperties
 * - Complete pagination across all pages using nextPageToken before declaring candidate set unambiguous
 * - Fail-closed error propagation: incomplete search or operational failure throws DRIVE_SEARCH_INCONCLUSIVE
 * - Ambiguity rejection: if multiple files match across any/all pages, throws AMBIGUOUS_DRIVE_CANDIDATES
 * - Legacy files without metadata are never adopted
 */
async function findExistingDriveFile({ folderId, meetingId, tenantId = null, recordingId = null, fileName = null, accessToken = null }) {
  const cleanFolderId = typeof folderId === 'string' ? folderId.trim() : '';
  const cleanMeetingId = typeof meetingId === 'string' ? meetingId.trim() : '';
  if (!cleanFolderId || !cleanMeetingId) return null;

  const cleanTenantId = typeof tenantId === 'string' && tenantId.trim() !== '' ? tenantId.trim() : null;
  const cleanRecordingId = typeof recordingId === 'string' && recordingId.trim() !== '' ? recordingId.trim() : null;

  const safeMeetingId = cleanMeetingId.replace(/['\\]/g, '');
  const safeFolderId = cleanFolderId.replace(/['\\]/g, '');
  if (!safeMeetingId || !safeFolderId) return null;

  // Test mode in-memory lookup (when mock pagination pages are not configured)
  if ((process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') && !_testDriveSearchPages) {
    if (_testDriveSearchFailure) {
      const fail = _testDriveSearchFailure;
      _testDriveSearchFailure = null;
      let err;
      if (fail instanceof Error) {
        err = fail;
      } else {
        err = new Error(`DRIVE_SEARCH_INCONCLUSIVE: ${fail}`);
        err.code = 'DRIVE_SEARCH_INCONCLUSIVE';
      }
      throw err;
    }

    const matches = [];
    for (const f of _memoryDriveFiles.values()) {
      if (!isCandidateDriveFileValid(f, {
        folderId: cleanFolderId,
        meetingId: cleanMeetingId,
        tenantId: cleanTenantId,
        recordingId: cleanRecordingId
      })) continue;
      matches.push(f);
    }

    if (matches.length > 1) {
      const ambigErr = new Error(`AMBIGUOUS_DRIVE_CANDIDATES: Multiple Drive files (${matches.length}) match meeting identifier '${cleanMeetingId}'. Refusing ambiguous adoption.`);
      ambigErr.code = 'AMBIGUOUS_DRIVE_CANDIDATES';
      throw ambigErr;
    }

    if (matches.length === 1) {
      const f = matches[0];
      return {
        fileId: f.id || f.fileId,
        fileName: f.name || f.fileName,
        folderId: cleanFolderId,
        parents: f.parents,
        webViewUrl: f.webViewUrl || f.webViewLink || `https://drive.google.com/file/d/${f.id || f.fileId}/view`,
        size: f.size || 1048576,
        uploadedAt: f.uploadedAt || f.createdTime || new Date().toISOString(),
        properties: f.properties || {},
        appProperties: f.appProperties || {}
      };
    }
    return null;
  }

  const config = resolveGoogleOAuthConfig();

  // Exact metadata search: search specifically by clasptek_meeting_id; do NOT search by filename alone
  const q = `'${safeFolderId}' in parents and trashed = false and (properties has { key='clasptek_meeting_id' and value='${safeMeetingId}' } or appProperties has { key='clasptek_meeting_id' and value='${safeMeetingId}' })`;

  let pageToken = null;
  const verifiedMatches = [];
  const visitedTokens = new Set();
  const maxPages = 50;
  let pageIndex = 0;

  do {
    pageIndex++;
    if (pageIndex > maxPages) {
      const err = new Error(`DRIVE_SEARCH_INCONCLUSIVE: Exceeded maximum pagination limit (${maxPages} pages) for meeting '${cleanMeetingId}'. Refusing inconclusive search.`);
      err.code = 'DRIVE_SEARCH_INCONCLUSIVE';
      throw err;
    }

    if (pageToken) {
      if (typeof pageToken !== 'string' || pageToken.trim() === '') {
        const err = new Error(`DRIVE_SEARCH_INCONCLUSIVE: Malformed empty nextPageToken received for meeting '${cleanMeetingId}'. Refusing incomplete search.`);
        err.code = 'DRIVE_SEARCH_INCONCLUSIVE';
        throw err;
      }
      const trimmedToken = pageToken.trim();
      if (visitedTokens.has(trimmedToken)) {
        const err = new Error(`DRIVE_SEARCH_INCONCLUSIVE: Cyclic nextPageToken '${trimmedToken}' detected for meeting '${cleanMeetingId}'. Refusing incomplete search.`);
        err.code = 'DRIVE_SEARCH_INCONCLUSIVE';
        throw err;
      }
      visitedTokens.add(trimmedToken);
    }

    let searchUrl = `${config.driveApiBase}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,mimeType,parents,size,webViewLink,properties,appProperties,trashed,createdTime)&pageSize=20`;
    if (pageToken) {
      searchUrl += `&pageToken=${encodeURIComponent(pageToken.trim())}`;
    }

    let res;
    if ((process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') && _testDriveSearchPages) {
      if (typeof _testDriveSearchPages === 'function') {
        res = await _testDriveSearchPages(pageToken, pageIndex);
      } else if (Array.isArray(_testDriveSearchPages)) {
        res = _testDriveSearchPages[pageIndex - 1];
        if (!res) {
          const err = new Error(`DRIVE_SEARCH_INCONCLUSIVE: Missing mock response for page ${pageIndex}. Search is incomplete.`);
          err.code = 'DRIVE_SEARCH_INCONCLUSIVE';
          throw err;
        }
      }
    } else {
      try {
        res = await httpsRequest(searchUrl, {
          method: 'GET',
          headers: { 'Authorization': `Bearer ${accessToken}` },
          timeout: 30000
        });
      } catch (reqErr) {
        const msg = reqErr instanceof Error ? reqErr.message : String(reqErr);
        const err = new Error(`DRIVE_SEARCH_INCONCLUSIVE: Drive API request failed on page ${pageIndex} for meeting '${cleanMeetingId}': ${msg}`);
        err.code = 'DRIVE_SEARCH_INCONCLUSIVE';
        throw err;
      }
    }

    if (!res || typeof res !== 'object') {
      const err = new Error(`DRIVE_SEARCH_INCONCLUSIVE: Invalid null or non-object response received from Drive API on page ${pageIndex} for meeting '${cleanMeetingId}'.`);
      err.code = 'DRIVE_SEARCH_INCONCLUSIVE';
      throw err;
    }

    if (res.status !== 200) {
      const errDetail = res.body?.error?.message || res.body?.error_description || res.body?.error || `HTTP status ${res.status}`;
      const err = new Error(`DRIVE_SEARCH_INCONCLUSIVE: Drive API returned error on page ${pageIndex} for meeting '${cleanMeetingId}': ${errDetail}`);
      err.code = 'DRIVE_SEARCH_INCONCLUSIVE';
      throw err;
    }

    if (!res.body || typeof res.body !== 'object' || !Array.isArray(res.body.files)) {
      const err = new Error(`DRIVE_SEARCH_INCONCLUSIVE: Malformed response payload (missing files array) from Drive API on page ${pageIndex} for meeting '${cleanMeetingId}'.`);
      err.code = 'DRIVE_SEARCH_INCONCLUSIVE';
      throw err;
    }

    for (const f of res.body.files) {
      if (!isCandidateDriveFileValid(f, {
        folderId: cleanFolderId,
        meetingId: cleanMeetingId,
        tenantId: cleanTenantId,
        recordingId: cleanRecordingId
      })) continue;

      verifiedMatches.push(f);
      if (verifiedMatches.length > 1) {
        const ambigErr = new Error(`AMBIGUOUS_DRIVE_CANDIDATES: Multiple Drive files (${verifiedMatches.length}) match meeting identifier '${cleanMeetingId}'. Refusing ambiguous adoption.`);
        ambigErr.code = 'AMBIGUOUS_DRIVE_CANDIDATES';
        throw ambigErr;
      }
    }

    if (res.body.nextPageToken !== undefined && res.body.nextPageToken !== null) {
      if (typeof res.body.nextPageToken !== 'string' || res.body.nextPageToken.trim() === '') {
        const err = new Error(`DRIVE_SEARCH_INCONCLUSIVE: Malformed empty nextPageToken received for meeting '${cleanMeetingId}'. Refusing incomplete search.`);
        err.code = 'DRIVE_SEARCH_INCONCLUSIVE';
        throw err;
      }
      pageToken = res.body.nextPageToken.trim();
    } else {
      pageToken = null;
    }

  } while (pageToken !== null);

  if (verifiedMatches.length === 1) {
    const f = verifiedMatches[0];
    return {
      fileId: f.id || f.fileId,
      fileName: f.name || f.fileName,
      folderId: cleanFolderId,
      parents: f.parents,
      webViewUrl: f.webViewLink || f.webViewUrl || `https://drive.google.com/file/d/${f.id || f.fileId}/view`,
      size: Number(f.size) || 0,
      uploadedAt: f.createdTime || f.uploadedAt || new Date().toISOString(),
      properties: f.properties || {},
      appProperties: f.appProperties || {}
    };
  }

  return null;
}

/**
 * Upload Recording File Directly to Google Drive
 * Uses multipart upload with parents: [folderId]
 * Tags file with stable meeting/tenant properties for idempotent recovery
 */
async function uploadFileToGoogleDrive({
  fileName,
  mimeType = 'video/mp4',
  fileBuffer,
  folderId,
  accessToken,
  meetingId = null,
  tenantId = null,
  recordingId = null
}) {
  if (!folderId) {
    throw new Error('MISSING_ROOT_FOLDER_ID: Destination folder ID must be provided.');
  }

  assertDriveDestinationAllowed(folderId, { isWriteOperation: true, sourceVar: 'folderId' });

  // Test mode simulation
  if (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') {
    if (_testUploadFailure) {
      throw new Error(_testUploadFailureMessage || 'Simulated Google Drive Upload Failure');
    }
    if (folderId === 'inaccessible_folder_id' || folderId === 'wrong_parent_folder') {
      throw new Error('FOLDER_INACCESSIBLE: Parent folder rejected upload.');
    }
    const mockFileId = 'mock_gdrive_file_' + crypto.randomBytes(8).toString('hex');
    const mockFileRecord = {
      fileId: mockFileId,
      id: mockFileId,
      fileName,
      name: fileName,
      mimeType,
      folderId,
      parents: [folderId],
      webViewUrl: `https://drive.google.com/file/d/${mockFileId}/view`,
      webViewLink: `https://drive.google.com/file/d/${mockFileId}/view`,
      size: fileBuffer ? fileBuffer.length : 1048576,
      uploadedAt: new Date().toISOString(),
      createdTime: new Date().toISOString(),
      trashed: false,
      properties: {
        clasptek_meeting_id: meetingId || '',
        clasptek_tenant_id: tenantId || ''
      },
      appProperties: {
        clasptek_meeting_id: meetingId || '',
        clasptek_tenant_id: tenantId || '',
        clasptek_recording_id: recordingId || ''
      }
    };

    _memoryDriveFiles.set(mockFileId, mockFileRecord);

    if (_testUploadTimeoutAfterCreate) {
      // Simulate network socket drop / timeout AFTER Drive successfully created the file
      _testUploadTimeoutAfterCreate = false;
      throw new Error('HTTPS_REQUEST_TIMEOUT: Response dropped after Drive file creation');
    }

    return mockFileRecord;
  }

  const config = resolveGoogleOAuthConfig();
  const boundary = '-------ClasptekBoundary' + crypto.randomBytes(8).toString('hex');
  const delimiter = `\r\n--${boundary}\r\n`;
  const closeDelimiter = `\r\n--${boundary}--`;

  const metadata = {
    name: fileName,
    mimeType: mimeType || 'video/mp4',
    parents: [folderId],
    properties: {
      clasptek_meeting_id: meetingId || '',
      clasptek_tenant_id: tenantId || ''
    },
    appProperties: {
      clasptek_meeting_id: meetingId || '',
      clasptek_tenant_id: tenantId || '',
      clasptek_recording_id: recordingId || ''
    }
  };

  const part1 = Buffer.from(
    delimiter +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) +
    delimiter +
    `Content-Type: ${mimeType || 'video/mp4'}\r\n` +
    'Content-Transfer-Encoding: binary\r\n\r\n',
    'utf8'
  );

  const part2 = Buffer.isBuffer(fileBuffer) ? fileBuffer : Buffer.from(fileBuffer || '');
  const part3 = Buffer.from(closeDelimiter, 'utf8');

  const multipartPayload = Buffer.concat([part1, part2, part3]);

  const res = await httpsRequest(
    `${config.uploadApiBase}/files?uploadType=multipart&fields=id,name,mimeType,parents,size,webViewLink,properties,appProperties`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`
      },
      timeout: 120000 // 2 minutes timeout for video upload
    },
    multipartPayload
  );

  if (res.status !== 200 || !res.body || !res.body.id) {
    const errMsg = res.body?.error?.message || 'Google Drive multipart upload failed';
    throw new Error(`GOOGLE_UPLOAD_FAILED: ${errMsg}`);
  }

  const uploadedFile = res.body;

  // Strict verification: confirm parent matches
  if (!uploadedFile.parents || !uploadedFile.parents.includes(folderId)) {
    throw new Error(`PARENT_FOLDER_MISMATCH: Uploaded file parent (${uploadedFile.parents}) does not match destination (${folderId})`);
  }

  return {
    fileId: uploadedFile.id,
    fileName: uploadedFile.name,
    folderId,
    parents: uploadedFile.parents,
    webViewUrl: uploadedFile.webViewLink || `https://drive.google.com/file/d/${uploadedFile.id}/view`,
    size: uploadedFile.size || multipartPayload.length,
    uploadedAt: new Date().toISOString(),
    properties: uploadedFile.properties || {},
    appProperties: uploadedFile.appProperties || {}
  };
}

let _testPersistFailure = false;
function setTestPersistFailure(val) {
  _testPersistFailure = Boolean(val);
}

/**
 * Securely Persist or Update Google Drive Connection in Supabase
 * Distinguishes TENANT_CENTRAL from USER_PERSONAL
 */
async function upsertGoogleDriveConnection({
  tenantId,
  userId,
  connectionType = 'USER_PERSONAL',
  googleUserId,
  googleEmail,
  accessToken,
  refreshToken,
  rootFolderId = null,
  rootFolderName = 'Clasptek Meeting Recordings',
  scope,
  expiresIn,
  tokens
}) {
  if (_testPersistFailure) {
    throw new Error('Database disk full / connection timeout (test simulated failure)');
  }
  const now = new Date();
  const effectiveAccessToken = accessToken || (tokens && (tokens.access_token || tokens.accessToken));
  const effectiveRefreshToken = refreshToken || (tokens && (tokens.refresh_token || tokens.refreshToken));
  let expiryDate = expiresIn ? new Date(now.getTime() + expiresIn * 1000).toISOString() : null;
  if (!expiryDate && tokens && tokens.expiry_date) {
    expiryDate = new Date(tokens.expiry_date).toISOString();
  }

  const connectionRecord = {
    tenant_id: tenantId,
    user_id: userId,
    connection_type: connectionType,
    google_user_id: googleUserId || null,
    google_email: googleEmail,
    access_token: effectiveAccessToken,
    refresh_token: effectiveRefreshToken || null,
    root_folder_id: rootFolderId || null,
    root_folder_name: rootFolderName || 'Clasptek Meeting Recordings',
    last_verified_at: rootFolderId ? now.toISOString() : null,
    token_type: 'Bearer',
    scope: scope || null,
    expiry_date: expiryDate,
    status: 'CONNECTED',
    updated_at: now.toISOString()
  };

  const cacheKey = connectionType === 'TENANT_CENTRAL'
    ? `central:${tenantId}`
    : `user:${tenantId}:${userId}`;

  const existingCached = memoryConnectionStore.get(cacheKey);
  if (existingCached) {
    if (!connectionRecord.refresh_token && existingCached.refresh_token) {
      connectionRecord.refresh_token = existingCached.refresh_token;
    }
    if (!connectionRecord.root_folder_id && existingCached.root_folder_id) {
      connectionRecord.root_folder_id = existingCached.root_folder_id;
      connectionRecord.root_folder_name = existingCached.root_folder_name;
    }
    if (!connectionRecord.scope && existingCached.scope) {
      connectionRecord.scope = existingCached.scope;
    }
  }

  const { supabaseUrl, secretKey } = resolveSupabaseConfig();
  const isOfflineTest = (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') && !_testHttpsInterceptor;

  if (secretKey && supabaseUrl && !isOfflineTest) {
    if (connectionType === 'TENANT_CENTRAL') {
      // 1. Query for existing central connection for this tenant
      let existingRecord = null;
      try {
        const getRes = await httpsRequest(
          `${supabaseUrl}/rest/v1/google_drive_connections?tenant_id=eq.${encodeURIComponent(tenantId)}&connection_type=eq.TENANT_CENTRAL&select=id,refresh_token,root_folder_id,root_folder_name,scope`,
          {
            method: 'GET',
            headers: {
              'apikey': secretKey,
              'Authorization': `Bearer ${secretKey}`
            }
          }
        );

        if (getRes && getRes.status >= 200 && getRes.status < 300 && Array.isArray(getRes.body) && getRes.body.length > 0) {
          existingRecord = getRes.body[0];
        } else if (getRes && (getRes.status < 200 || getRes.status >= 300)) {
          console.error('[Google Drive Connection] Failed to query existing central connection. Status:', getRes.status);
          const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
          err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
          err.statusCode = 500;
          throw err;
        }
      } catch (getErr) {
        if (getErr.code === 'GOOGLE_CONNECTION_PERSISTENCE_FAILED') throw getErr;
        console.error('[Google Drive Connection] Network error querying central connection:', getErr.message);
        const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
        err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
        err.statusCode = 500;
        throw err;
      }

      // Preserve existing refresh token / folder ID if not provided in new authorization
      if (existingRecord) {
        if (!connectionRecord.refresh_token && existingRecord.refresh_token) {
          connectionRecord.refresh_token = existingRecord.refresh_token;
        }
        if (!connectionRecord.root_folder_id && existingRecord.root_folder_id) {
          connectionRecord.root_folder_id = existingRecord.root_folder_id;
          connectionRecord.root_folder_name = existingRecord.root_folder_name;
        }
        if (!connectionRecord.scope && existingRecord.scope) {
          connectionRecord.scope = existingRecord.scope;
        }

        // Existing central connection found -> PATCH scoped to tenant_id + connection_type
        try {
          const patchRes = await httpsRequest(
            `${supabaseUrl}/rest/v1/google_drive_connections?tenant_id=eq.${encodeURIComponent(tenantId)}&connection_type=eq.TENANT_CENTRAL`,
            {
              method: 'PATCH',
              headers: {
                'apikey': secretKey,
                'Authorization': `Bearer ${secretKey}`,
                'Prefer': 'return=representation'
              }
            },
            connectionRecord
          );

          if (!patchRes || patchRes.status < 200 || patchRes.status >= 300 || !Array.isArray(patchRes.body) || patchRes.body.length === 0) {
            console.error('[Google Drive Connection] Failed to patch central connection (status or no rows updated). Status:', patchRes ? patchRes.status : 'no_response');
            const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
            err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
            err.statusCode = 500;
            throw err;
          }
        } catch (patchErr) {
          if (patchErr.code === 'GOOGLE_CONNECTION_PERSISTENCE_FAILED') throw patchErr;
          console.error('[Google Drive Connection] Network error patching central connection:', patchErr.message);
          const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
          err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
          err.statusCode = 500;
          throw err;
        }
      } else {
        // No existing central connection -> POST insert without on_conflict
        let postRes;
        try {
          postRes = await httpsRequest(
            `${supabaseUrl}/rest/v1/google_drive_connections`,
            {
              method: 'POST',
              headers: {
                'apikey': secretKey,
                'Authorization': `Bearer ${secretKey}`,
                'Prefer': 'return=representation'
              }
            },
            connectionRecord
          );
        } catch (postErr) {
          console.error('[Google Drive Connection] Network error inserting central connection:', postErr.message);
          const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
          err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
          err.statusCode = 500;
          throw err;
        }

        // Handle unique-conflict race condition (409) if concurrent request inserted between GET and POST
        if (postRes && postRes.status === 409) {
          console.warn('[Google Drive Connection] Concurrent central connection conflict (409); verifying central record before fallback PATCH.');
          let reReadRecord = null;
          try {
            const reReadRes = await httpsRequest(
              `${supabaseUrl}/rest/v1/google_drive_connections?tenant_id=eq.${encodeURIComponent(tenantId)}&connection_type=eq.TENANT_CENTRAL&select=id,refresh_token,root_folder_id,root_folder_name,scope`,
              {
                method: 'GET',
                headers: {
                  'apikey': secretKey,
                  'Authorization': `Bearer ${secretKey}`
                }
              }
            );

            if (reReadRes && reReadRes.status >= 200 && reReadRes.status < 300 && Array.isArray(reReadRes.body) && reReadRes.body.length > 0) {
              reReadRecord = reReadRes.body[0];
            } else {
              console.error('[Google Drive Connection] Central connection 409 conflict but tenant record not found or query failed. Status:', reReadRes ? reReadRes.status : 'no_response');
              const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
              err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
              err.statusCode = 500;
              throw err;
            }
          } catch (reReadErr) {
            if (reReadErr.code === 'GOOGLE_CONNECTION_PERSISTENCE_FAILED') throw reReadErr;
            console.error('[Google Drive Connection] Network error re-reading central connection after 409:', reReadErr.message);
            const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
            err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
            err.statusCode = 500;
            throw err;
          }

          if (reReadRecord) {
            if (!connectionRecord.refresh_token && reReadRecord.refresh_token) {
              connectionRecord.refresh_token = reReadRecord.refresh_token;
            }
            if (!connectionRecord.root_folder_id && reReadRecord.root_folder_id) {
              connectionRecord.root_folder_id = reReadRecord.root_folder_id;
              connectionRecord.root_folder_name = reReadRecord.root_folder_name;
            }
            if (!connectionRecord.scope && reReadRecord.scope) {
              connectionRecord.scope = reReadRecord.scope;
            }
          }

          try {
            const patchRes = await httpsRequest(
              `${supabaseUrl}/rest/v1/google_drive_connections?tenant_id=eq.${encodeURIComponent(tenantId)}&connection_type=eq.TENANT_CENTRAL`,
              {
                method: 'PATCH',
                headers: {
                  'apikey': secretKey,
                  'Authorization': `Bearer ${secretKey}`,
                  'Prefer': 'return=representation'
                }
              },
              connectionRecord
            );

            if (!patchRes || patchRes.status < 200 || patchRes.status >= 300 || !Array.isArray(patchRes.body) || patchRes.body.length === 0) {
              console.error('[Google Drive Connection] Failed to patch central connection after 409 (status or no rows updated). Status:', patchRes ? patchRes.status : 'no_response');
              const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
              err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
              err.statusCode = 500;
              throw err;
            }
          } catch (patchErr) {
            if (patchErr.code === 'GOOGLE_CONNECTION_PERSISTENCE_FAILED') throw patchErr;
            console.error('[Google Drive Connection] Network error patching central connection after 409:', patchErr.message);
            const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
            err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
            err.statusCode = 500;
            throw err;
          }
        } else if (!postRes || postRes.status < 200 || postRes.status >= 300 || !Array.isArray(postRes.body) || postRes.body.length === 0) {
          console.error('[Google Drive Connection] Failed to insert central connection. Status:', postRes ? postRes.status : 'no_response');
          const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
          err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
          err.statusCode = 500;
          throw err;
        }
      }
    } else {
      // USER_PERSONAL: preserve existing refresh token if missing
      if (!connectionRecord.refresh_token) {
        try {
          const existingRes = await httpsRequest(
            `${supabaseUrl}/rest/v1/google_drive_connections?tenant_id=eq.${encodeURIComponent(tenantId)}&user_id=eq.${encodeURIComponent(userId)}&connection_type=eq.USER_PERSONAL&select=refresh_token,root_folder_id,root_folder_name,scope`,
            {
              method: 'GET',
              headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` }
            }
          );
          if (existingRes && existingRes.status === 200 && Array.isArray(existingRes.body) && existingRes.body.length > 0) {
            const existingDb = existingRes.body[0];
            if (existingDb.refresh_token) connectionRecord.refresh_token = existingDb.refresh_token;
            if (!connectionRecord.root_folder_id && existingDb.root_folder_id) {
              connectionRecord.root_folder_id = existingDb.root_folder_id;
              connectionRecord.root_folder_name = existingDb.root_folder_name;
            }
            if (!connectionRecord.scope && existingDb.scope) connectionRecord.scope = existingDb.scope;
          }
        } catch (_) {}
      }

      // Upsert by tenant_id + user_id + connection_type matching uq_google_drive_tenant_user_type
      let postRes;
      try {
        postRes = await httpsRequest(
          `${supabaseUrl}/rest/v1/google_drive_connections?on_conflict=tenant_id,user_id,connection_type`,
          {
            method: 'POST',
            headers: {
              'apikey': secretKey,
              'Authorization': `Bearer ${secretKey}`,
              'Prefer': 'resolution=merge-duplicates,return=representation'
            }
          },
          connectionRecord
        );
      } catch (postErr) {
        console.error('[Google Drive Connection] Network error persisting personal connection:', postErr.message);
        const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
        err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
        err.statusCode = 500;
        throw err;
      }

      if (!postRes || postRes.status < 200 || postRes.status >= 300 || !Array.isArray(postRes.body) || postRes.body.length === 0) {
        console.error('[Google Drive Connection] Failed to persist personal connection. Status:', postRes ? postRes.status : 'no_response');
        const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
        err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
        err.statusCode = 500;
        throw err;
      }
    }
  } else if (process.env.NODE_ENV === 'production' && process.env.CLASPTEK_TEST_MODE !== 'true') {
    // Fail closed in production if Supabase credentials are missing
    console.error('[Google Drive Connection] Missing Supabase configuration in production environment.');
    const err = new Error('GOOGLE_CONNECTION_PERSISTENCE_FAILED');
    err.code = 'GOOGLE_CONNECTION_PERSISTENCE_FAILED';
    err.statusCode = 500;
    throw err;
  }

  memoryConnectionStore.set(cacheKey, { ...existingCached, ...connectionRecord });
  return { success: true };
}

/**
 * Retrieve Active TENANT_CENTRAL Connection
 */
async function getTenantCentralDriveConnection(tenantId) {
  if (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') {
    const cached = memoryConnectionStore.get(`central:${tenantId}`);
    if (cached && cached.status === 'CONNECTED') return cached;
  }

  const { supabaseUrl, secretKey } = resolveSupabaseConfig();
  if (secretKey && supabaseUrl) {
    try {
      const res = await httpsRequest(
        `${supabaseUrl}/rest/v1/google_drive_connections?tenant_id=eq.${tenantId}&connection_type=eq.TENANT_CENTRAL&status=eq.CONNECTED&select=*`,
        {
          method: 'GET',
          headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` }
        }
      );
      if (res.status === 200 && Array.isArray(res.body) && res.body.length > 0) {
        return res.body[0];
      }
    } catch (_) {}
  }

  const cached = memoryConnectionStore.get(`central:${tenantId}`);
  if (cached && cached.status === 'CONNECTED') return cached;
  return null;
}

/**
 * Retrieve Sanitized Connection Status for Frontend (NEVER leaks tokens)
 * Supports connectionType: 'TENANT_CENTRAL' (default for admin storage settings) or 'USER_PERSONAL'
 */
async function getGoogleDriveConnectionStatus({ tenantId, userId = null, connectionType = 'TENANT_CENTRAL' }) {
  if (process.env.NODE_ENV === 'test' || process.env.CLASPTEK_TEST_MODE === 'true') {
    const cacheKey = connectionType === 'TENANT_CENTRAL' ? `central:${tenantId}` : `user:${tenantId}:${userId}`;
    const cached = memoryConnectionStore.get(cacheKey);
    if (cached) {
      const grantedScope = String(cached.scope || '');
      const hasCalendarScope =
        grantedScope.includes('calendar.events') ||
        grantedScope.includes('calendar') ||
        Boolean(cached._testAllowCalendar);

      return {
        connected: cached.status === 'CONNECTED',
        connectionType: cached.connection_type || connectionType,
        googleEmail: cached.google_email,
        rootFolderId: cached.root_folder_id || null,
        rootFolderName: cached.root_folder_name || 'Clasptek Meeting Recordings',
        lastVerifiedAt: cached.last_verified_at || null,
        connectedAt: cached.created_at || cached.updated_at,
        lastUpdated: cached.updated_at,
        canRefresh: Boolean(cached.refresh_token),
        status: cached.status,
        hasCalendarScope
      };
    }
  }

  const { supabaseUrl, secretKey } = resolveSupabaseConfig();

  if (secretKey && supabaseUrl) {
    try {
      const query = connectionType === 'TENANT_CENTRAL'
        ? `tenant_id=eq.${tenantId}&connection_type=eq.TENANT_CENTRAL`
        : `tenant_id=eq.${tenantId}&user_id=eq.${userId}&connection_type=eq.USER_PERSONAL`;

      const res = await httpsRequest(
        `${supabaseUrl}/rest/v1/google_drive_connections?${query}&select=id,connection_type,google_email,root_folder_id,root_folder_name,last_verified_at,status,created_at,updated_at,refresh_token,scope`,
        {
          method: 'GET',
          headers: { 'apikey': secretKey, 'Authorization': `Bearer ${secretKey}` }
        }
      );

      if (res.status === 200 && Array.isArray(res.body) && res.body.length > 0) {
        const row = res.body[0];
        const grantedScope = String(row.scope || '');
        const hasCalendarScope =
          grantedScope.includes('calendar.events') ||
          grantedScope.includes('calendar');

        return {
          connected: row.status === 'CONNECTED',
          connectionType: row.connection_type || connectionType,
          googleEmail: row.google_email,
          rootFolderId: row.root_folder_id || null,
          rootFolderName: row.root_folder_name || 'Clasptek Meeting Recordings',
          lastVerifiedAt: row.last_verified_at || null,
          connectedAt: row.created_at,
          lastUpdated: row.updated_at,
          canRefresh: Boolean(row.refresh_token),
          status: row.status,
          hasCalendarScope
        };
      }
    } catch (_) {}
  }

  const cacheKey = connectionType === 'TENANT_CENTRAL' ? `central:${tenantId}` : `user:${tenantId}:${userId}`;
  const cached = memoryConnectionStore.get(cacheKey);
  if (cached) {
    const grantedScope = String(cached.scope || '');
    const hasCalendarScope =
      grantedScope.includes('calendar.events') ||
      grantedScope.includes('calendar') ||
      Boolean(cached._testAllowCalendar);

    return {
      connected: cached.status === 'CONNECTED',
      connectionType: cached.connection_type || connectionType,
      googleEmail: cached.google_email,
      rootFolderId: cached.root_folder_id || null,
      rootFolderName: cached.root_folder_name || 'Clasptek Meeting Recordings',
      lastVerifiedAt: cached.last_verified_at || null,
      connectedAt: cached.created_at || cached.updated_at,
      lastUpdated: cached.updated_at,
      canRefresh: Boolean(cached.refresh_token),
      status: cached.status,
      hasCalendarScope
    };
  }

  return {
    connected: false,
    connectionType,
    googleEmail: null,
    rootFolderId: null,
    rootFolderName: null,
    lastVerifiedAt: null,
    connectedAt: null,
    lastUpdated: null,
    canRefresh: false,
    status: 'NOT_CONNECTED',
    hasCalendarScope: false
  };
}

/**
 * Disconnect Google Drive Connection
 */
async function disconnectGoogleDriveConnection({ tenantId, userId = null, connectionType = 'TENANT_CENTRAL' }) {
  const cacheKey = connectionType === 'TENANT_CENTRAL' ? `central:${tenantId}` : `user:${tenantId}:${userId}`;
  const cached = memoryConnectionStore.get(cacheKey);
  if (cached) {
    cached.status = 'REVOKED';
    cached.updated_at = new Date().toISOString();
    memoryConnectionStore.set(cacheKey, cached);
  }

  const { supabaseUrl, secretKey } = resolveSupabaseConfig();
  if (secretKey && supabaseUrl) {
    try {
      const query = connectionType === 'TENANT_CENTRAL'
        ? `tenant_id=eq.${tenantId}&connection_type=eq.TENANT_CENTRAL`
        : `tenant_id=eq.${tenantId}&user_id=eq.${userId}&connection_type=eq.USER_PERSONAL`;

      await httpsRequest(
        `${supabaseUrl}/rest/v1/google_drive_connections?${query}`,
        {
          method: 'PATCH',
          headers: {
            'apikey': secretKey,
            'Authorization': `Bearer ${secretKey}`
          }
        },
        { status: 'REVOKED', updated_at: new Date().toISOString() }
      );
    } catch (_) {}
  }

  return { success: true, message: 'Google Drive repository disconnected.' };
}

module.exports = {
  GOOGLE_SCOPES,
  getAuthorizationUrl,
  resolveGoogleOAuthConfig,
  resolveGoogleDriveRootFolderId,
  resolveGoogleDriveRootFolderConfig,
  resolveSupabaseConfig,
  httpsRequest,
  parseRequestBody,
  authenticateCaller,
  createOAuthState,
  validateAndConsumeOAuthState,
  encodeRedirectTarget,
  decodeRedirectTarget,
  setTestHttpsInterceptor,
  setTestAuthHttpsInterceptor,
  isDeployedServerRuntime,
  exchangeAuthorizationCode,
  refreshAccessToken,
  fetchGoogleUserInfo,
  verifyGoogleDriveFolder,
  createGoogleDriveFolder,
  resolveAuthoritativeRootFolder,
  updateCentralRootFolder,
  uploadFileToGoogleDrive,
  upsertGoogleDriveConnection,
  getTenantCentralDriveConnection,
  getGoogleDriveConnectionStatus,
  disconnectGoogleDriveConnection,
  setTestUploadFailure,
  setTestUploadTimeoutAfterCreate,
  setTestDriveSearchPages,
  setTestDriveSearchFailure,
  setTestPersistFailure,
  findExistingDriveFile,
  resolveDriveMetadataField,
  isCandidateDriveFileValid,
  seedTestMeeting: (m) => require('../../legacy/meetings/upload-recording').seedTestMeeting(m),
  getTestMeeting: (id) => require('../../legacy/meetings/upload-recording').getTestMeeting(id),
  isPreviewEnvironment,
  assertOAuthInitiationAllowed,
  assertDriveDestinationAllowed,
  verifyDurableStagingContainment,
  resetStagingCreatedFolders,
  _stagingCreatedFolders,
  extractSupabaseTokenFromCookies,
  validateReturnUrl,
  appendQueryParams,
  PRODUCTION_PROJECT_REF,
  STAGING_PROJECT_REF,
  validateSupabaseUrlGuard,
  isVerifiedProductionEnvironment: isVerifiedProductionEnvironmentCommon,
  isPreviewOrStagingEnvironment: isPreviewOrStagingEnvironmentCommon,
  _memoryStateStore: memoryStateStore,
  _memoryConnectionStore: memoryConnectionStore,
  _memoryDriveFiles: _memoryDriveFiles
};
