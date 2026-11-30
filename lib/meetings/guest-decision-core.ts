/**
 * lib/meetings/guest-decision-core.ts — Internal Guest-Request State Machine & Decision Core
 *
 * Strictly internal pure business logic for external guest-request authorization,
 * state-transition validation, optimistic concurrency signaling, and token lifecycle ordering.
 *
 * Security invariants (Phase 2B.4A.9 — R-18 / R-20):
 * - Contains ZERO database client imports and ZERO HTTP route exports.
 * - Explicit finite state machine over existing PostgreSQL statuses
 *   ('PENDING', 'APPROVED', 'REJECTED', 'REVOKED', 'EXPIRED'):
 *       PENDING  + APPROVE -> APPROVED  (mints LiveKit token)
 *       PENDING  + REJECT  -> REJECTED  (terminal)
 *       APPROVED + REVOKE  -> REVOKED   (terminal; clears DB token)
 *       All other transitions (including APPROVED -> APPROVE, REJECTED -> APPROVE,
 *       REVOKED -> APPROVE, PENDING -> REVOKE, EXPIRED -> *) FAIL CLOSED with
 *       INVALID_TRANSITION (HTTP 409) or EXPIRED (HTTP 400).
 * - Optimistic concurrency: persistDecision MUST condition on expectedCurrentStatus
 *   and treat zero updated rows as CONFLICT (HTTP 409), never success.
 * - Production isolation (R-20): offline test harness helper unconditionally refuses
 *   execution whenever NODE_ENV === 'production' or deployment production markers
 *   (VERCEL, VERCEL_ENV=production, CLASPTEK_ENV=production) are present — no custom
 *   env var can ever override this prohibition.
 */

import type { ParticipantAccess } from '@/types/meetings';

export type GuestRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVOKED' | 'EXPIRED';

export interface GuestRequestRecord {
  id: string;
  tenantId: string;
  meetingId: string;
  meetingPublicId: string;
  guestName: string;
  guestEmail: string;
  guestOrganization?: string | null;
  status: GuestRequestStatus;
  requestToken: string;
  livekitToken?: string | null;
  livekitServerUrl?: string | null;
  requestedAt: string;
  decidedAt?: string | null;
  decidedBy?: string | null;
  expiresAt: string;
}

export interface GuestDecisionActualMeeting {
  id: string;
  tenantId: string;
  publicId: string;
  participantAccess: ParticipantAccess | string | null;
  facilitatorId?: string | null;
  cohortId?: string | null;
  sfuProvider?: string | null;
  status: string | null;
}

/**
 * F-39A-01: Strict fail-closed lifecycle allowlist for guest APPROVE decisions.
 * Only exact 'SCHEDULED' and 'LIVE' database values are approval-eligible.
 * Rejects COMPLETED, CANCELLED, legacy ENDED, NULL, empty, whitespace, and unknown values.
 */
export function isApprovalEligibleMeetingStatus(status: unknown): status is 'SCHEDULED' | 'LIVE' {
  return typeof status === 'string' && (status === 'SCHEDULED' || status === 'LIVE');
}

/**
 * F-75-01 / F-39A-01: Strict fail-closed access-mode check for guest APPROVE decisions.
 * Only exact 'PUBLIC_TOKEN' is eligible; never coerces NULL, missing, or unknown values.
 */
export function isPublicTokenParticipantAccess(access: unknown): access is 'PUBLIC_TOKEN' {
  return typeof access === 'string' && access === 'PUBLIC_TOKEN';
}

/**
 * F-39A-01: Authoritative raw-database-row mapper for guest approval decisions.
 * Preserves exact database status and participant_access verbatim without display fallback
 * coercion (never turns NULL, empty, whitespace, legacy ENDED, or unknown into 'SCHEDULED').
 * Fails closed (returns null) on soft-deleted rows or missing identity keys.
 */
export function mapDbRowToGuestDecisionMeeting(
  row: Record<string, unknown> | null | undefined
): GuestDecisionActualMeeting | null {
  if (!row || row.deleted_at) {
    return null;
  }

  const id = typeof row.id === 'string' ? row.id.trim() : '';
  const tenantId = typeof row.tenant_id === 'string' ? row.tenant_id.trim() : '';
  const publicId = typeof row.public_id === 'string' ? row.public_id.trim() : '';
  if (!id || !tenantId || !publicId) {
    return null;
  }

  const rawStatus = typeof row.status === 'string' ? row.status : null;
  const rawAccess = typeof row.participant_access === 'string' ? row.participant_access : null;
  const rawProvider =
    typeof row.provider === 'string' && row.provider.trim()
      ? row.provider.trim().toLowerCase()
      : typeof row.sfu_provider === 'string' && row.sfu_provider.trim()
        ? row.sfu_provider.trim().toLowerCase()
        : null;

  return {
    id,
    tenantId,
    publicId,
    participantAccess: rawAccess,
    facilitatorId: typeof row.facilitator_id === 'string' ? row.facilitator_id : null,
    cohortId: typeof row.cohort_id === 'string' ? row.cohort_id : null,
    sfuProvider: rawProvider,
    status: rawStatus,
  };
}

export interface DecideGuestRequestParams {
  requestId: string;
  decision: 'APPROVE' | 'REJECT' | 'REVOKE';
  deciderUserId: string;
  deciderRole: string;
  tenantId: string;
  meetingPublicId: string;
}

export type GuestDecisionResultStatus =
  | 'APPROVED'
  | 'REJECTED'
  | 'REVOKED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'INVALID_DECISION'
  | 'INVALID_TRANSITION'
  | 'CONFLICT'
  | 'EXPIRED'
  | 'GUEST_ACCESS_DISABLED'
  | 'INVALID_PROVIDER'
  | 'MEETING_CLOSED'
  | 'TOKEN_ERROR'
  | 'PERSISTENCE_ERROR';

export interface GuestDecisionResult {
  success: boolean;
  status: GuestDecisionResultStatus;
  error?: string;
  /**
   * Honest revocation scope disclosure (R-18C):
   * LiveKitService generates stateless HS256 JWTs with no server-side participant eviction API,
   * so REVOKE clears the stored DB token and prevents re-approval / future polling delivery,
   * but cannot remotely terminate an already-connected LiveKit room participant.
   */
  revocationScope?: 'DB_TOKEN_CLEARED_AND_TERMINAL_ONLY';
}

export type AuthoritativeReadResult<T> =
  | { ok: true; data: T | null }
  | { ok: false; error: string };

export type AuthoritativePersistResult =
  | { ok: true; persistedStatus: 'APPROVED' | 'REJECTED' | 'REVOKED' }
  | { ok: false; reason: 'CONFLICT' | 'PERSISTENCE_ERROR'; error: string };

export interface DecideGuestRequestDeps {
  loadRequest: (
    requestId: string,
    tenantId: string
  ) => Promise<AuthoritativeReadResult<GuestRequestRecord>>;
  loadMeeting: (
    meetingPublicId: string,
    tenantId: string
  ) => Promise<AuthoritativeReadResult<GuestDecisionActualMeeting>>;
  isFacilitatorAssignedToMeeting: (
    deciderUserId: string,
    tenantId: string,
    meeting: GuestDecisionActualMeeting
  ) => Promise<AuthoritativeReadResult<boolean>>;
  generateGuestToken: (record: GuestRequestRecord) => Promise<{ token: string; serverUrl: string }>;
  persistDecision: (
    record: GuestRequestRecord,
    expectedCurrentStatus: GuestRequestStatus,
    tenantId: string,
    meetingPublicId: string,
    updatedAt: string
  ) => Promise<AuthoritativePersistResult>;
}

/**
 * R-14A: Canonical least-privilege allowlist for meeting guest-request management.
 * Aligned with lib/meetings/recording-service.ts: Super Admin & assigned Facilitator ONLY.
 */
export const PERMITTED_GUEST_HOST_ROLES = new Set<string>(['Super Admin', 'Facilitator']);

/**
 * Explicit allowed state transitions for external guest requests (R-18A):
 *   - PENDING  -> APPROVE (APPROVED) | REJECT (REJECTED)
 *   - APPROVED -> REVOKE  (REVOKED)
 *   - REJECTED, REVOKED, EXPIRED are strictly terminal (no re-approval or re-decision).
 */
export function validateGuestStatusTransition(
  currentStatus: GuestRequestStatus,
  decision: 'APPROVE' | 'REJECT' | 'REVOKE'
): { allowed: true; targetStatus: 'APPROVED' | 'REJECTED' | 'REVOKED' } | {
  allowed: false;
  code: 'INVALID_TRANSITION' | 'EXPIRED';
  error: string;
} {
  if (currentStatus === 'EXPIRED') {
    return {
      allowed: false,
      code: 'EXPIRED',
      error: 'Guest request has expired and can no longer be modified.',
    };
  }

  if (currentStatus === 'PENDING') {
    if (decision === 'APPROVE') return { allowed: true, targetStatus: 'APPROVED' };
    if (decision === 'REJECT') return { allowed: true, targetStatus: 'REJECTED' };
    return {
      allowed: false,
      code: 'INVALID_TRANSITION',
      error: 'Pending guest requests cannot be revoked; use REJECT to decline a pending request.',
    };
  }

  if (currentStatus === 'APPROVED') {
    if (decision === 'REVOKE') return { allowed: true, targetStatus: 'REVOKED' };
    if (decision === 'APPROVE') {
      return {
        allowed: false,
        code: 'INVALID_TRANSITION',
        error: 'Guest request is already approved; duplicate approval is not permitted.',
      };
    }
    return {
      allowed: false,
      code: 'INVALID_TRANSITION',
      error: 'Approved guest requests cannot be rejected; use REVOKE to revoke access.',
    };
  }

  if (currentStatus === 'REJECTED') {
    return {
      allowed: false,
      code: 'INVALID_TRANSITION',
      error: 'Rejected guest requests are terminal and cannot be re-approved or modified.',
    };
  }

  if (currentStatus === 'REVOKED') {
    return {
      allowed: false,
      code: 'INVALID_TRANSITION',
      error: 'Revoked guest requests are terminal and cannot be re-approved or modified.',
    };
  }

  return {
    allowed: false,
    code: 'INVALID_TRANSITION',
    error: 'Unsupported guest request state transition.',
  };
}

/**
 * R-20: Detects production / deployed runtime unconditionally.
 * No custom environment variable or request input can ever bypass this guard.
 */
export function isProductionOrDeployedRuntime(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (
    env.NODE_ENV === 'production' ||
    Boolean(env.VERCEL) ||
    env.VERCEL_ENV === 'production' ||
    env.CLASPTEK_ENV === 'production'
  );
}

/**
 * Internal pure decision engine invoked by decideGuestRequest() in guest-requests.ts.
 * Enforces:
 *   1. Input & canonical role validation
 *   2. Authoritative DB lookup & tenant + cross-meeting IDOR checks
 *   3. Facilitator / cohort lead assignment check against actual meeting
 *   4. Expiration & strict state-transition validation (R-18A)
 *   5. LiveKit token generation ONLY for valid PENDING -> APPROVED transitions
 *   6. Conditional optimistic-concurrency DB update checking expectedCurrentStatus (R-18B)
 */
export async function executeGuestDecisionInternal(
  params: DecideGuestRequestParams,
  deps: DecideGuestRequestDeps
): Promise<GuestDecisionResult> {
  const cleanRequestId = String(params.requestId || '').trim();
  const cleanTenantId = String(params.tenantId || '').trim();
  const cleanMeetingPublicId = String(params.meetingPublicId || '').trim();
  const cleanDeciderUserId = String(params.deciderUserId || '').trim();
  const cleanDeciderRole = String(params.deciderRole || '').trim();

  if (!cleanRequestId || !cleanTenantId || !cleanMeetingPublicId || !cleanDeciderUserId) {
    return {
      success: false,
      status: 'INVALID_REQUEST',
      error: 'Missing required request, tenant, meeting, or actor identifier.',
    };
  }

  if (!['APPROVE', 'REJECT', 'REVOKE'].includes(params.decision)) {
    return { success: false, status: 'INVALID_DECISION', error: 'Unsupported guest decision.' };
  }

  // 1. Canonical least-privilege role enforcement (Super Admin or Facilitator ONLY)
  if (!PERMITTED_GUEST_HOST_ROLES.has(cleanDeciderRole)) {
    return {
      success: false,
      status: 'FORBIDDEN',
      error: 'Caller role is not authorized to manage meeting guest requests.',
    };
  }

  // 2. Authoritative database lookup strictly scoped by requestId + tenantId
  let loadReqRes: AuthoritativeReadResult<GuestRequestRecord>;
  try {
    loadReqRes = await deps.loadRequest(cleanRequestId, cleanTenantId);
  } catch {
    return {
      success: false,
      status: 'PERSISTENCE_ERROR',
      error: 'Unable to read guest request from authoritative storage.',
    };
  }

  if (!loadReqRes.ok) {
    return {
      success: false,
      status: 'PERSISTENCE_ERROR',
      error: 'Unable to read guest request from authoritative storage.',
    };
  }

  const record = loadReqRes.data;
  if (!record) {
    return { success: false, status: 'NOT_FOUND', error: 'Guest request not found.' };
  }

  // 3. Cross-tenant verification
  if (record.tenantId !== cleanTenantId) {
    return { success: false, status: 'FORBIDDEN', error: 'Cross-tenant access forbidden.' };
  }

  // 4. Cross-meeting IDOR guard: caller-supplied meetingPublicId MUST match record's actual meeting,
  // and the stored guest request MUST carry a non-empty authoritative meeting UUID (F-39C-01).
  const actualMeetingPublicId = typeof record.meetingPublicId === 'string' ? record.meetingPublicId.trim() : '';
  const recordMeetingId = typeof record.meetingId === 'string' ? record.meetingId.trim() : '';
  if (!actualMeetingPublicId || actualMeetingPublicId !== cleanMeetingPublicId || !recordMeetingId) {
    return {
      success: false,
      status: 'FORBIDDEN',
      error: 'Guest request does not belong to the specified meeting.',
    };
  }

  // 5. Retrieve the actual associated meeting using the validated cleanTenantId (F-39C-02)
  // and enforce exact tenant + publicId + meeting UUID identity binding (F-39C-01, fail closed).
  let loadMeetingRes: AuthoritativeReadResult<GuestDecisionActualMeeting>;
  try {
    loadMeetingRes = await deps.loadMeeting(actualMeetingPublicId, cleanTenantId);
  } catch {
    return {
      success: false,
      status: 'PERSISTENCE_ERROR',
      error: 'Unable to verify associated meeting from authoritative storage.',
    };
  }

  if (!loadMeetingRes.ok) {
    return {
      success: false,
      status: 'PERSISTENCE_ERROR',
      error: 'Unable to verify associated meeting from authoritative storage.',
    };
  }

  const actualMeeting = loadMeetingRes.data;
  const actualMeetingId =
    actualMeeting && typeof actualMeeting.id === 'string' ? actualMeeting.id.trim() : '';
  const actualMeetingTenantId =
    actualMeeting && typeof actualMeeting.tenantId === 'string' ? actualMeeting.tenantId.trim() : '';
  const actualMeetingPubId =
    actualMeeting && typeof actualMeeting.publicId === 'string' ? actualMeeting.publicId.trim() : '';
  if (
    !actualMeeting ||
    !actualMeetingId ||
    actualMeetingId !== recordMeetingId ||
    actualMeetingTenantId !== cleanTenantId ||
    actualMeetingPubId !== actualMeetingPublicId
  ) {
    return {
      success: false,
      status: 'FORBIDDEN',
      error: 'Associated meeting could not be verified for this tenant.',
    };
  }

  // 6. Independently verify facilitator assignment to the ACTUAL meeting (or its cohort)
  if (cleanDeciderRole === 'Facilitator') {
    let assignedRes: AuthoritativeReadResult<boolean>;
    try {
      assignedRes = await deps.isFacilitatorAssignedToMeeting(
        cleanDeciderUserId,
        cleanTenantId,
        actualMeeting
      );
    } catch {
      return {
        success: false,
        status: 'PERSISTENCE_ERROR',
        error: 'Unable to verify facilitator assignment for this meeting.',
      };
    }

    if (!assignedRes.ok) {
      return {
        success: false,
        status: 'PERSISTENCE_ERROR',
        error: 'Unable to verify facilitator assignment for this meeting.',
      };
    }

    if (!assignedRes.data) {
      return {
        success: false,
        status: 'FORBIDDEN',
        error: 'You are not assigned as facilitator for the meeting associated with this guest request.',
      };
    }
  }

  // 7. Strict state-transition validation against current persisted DB status (R-18A)
  const expectedCurrentStatus = record.status;
  const transition = validateGuestStatusTransition(expectedCurrentStatus, params.decision);
  if (!transition.allowed) {
    return {
      success: false,
      status: transition.code,
      error: transition.error,
    };
  }

  // 8. Check guest request expiration (applies to PENDING admission/rejection; REVOKE still allowed on active approved)
  if (params.decision !== 'REVOKE' && new Date(record.expiresAt) <= new Date()) {
    return { success: false, status: 'EXPIRED', error: 'Guest request has expired.' };
  }

  const nowIso = new Date().toISOString();
  const nextRecord: GuestRequestRecord = { ...record };

  if (params.decision === 'APPROVE') {
    if (!isPublicTokenParticipantAccess(actualMeeting.participantAccess)) {
      return {
        success: false,
        status: 'GUEST_ACCESS_DISABLED',
        error: 'This meeting does not allow public guest admission.',
      };
    }
    const normalizedProvider = String(actualMeeting.sfuProvider || '').toLowerCase();
    if (normalizedProvider === 'google_meet') {
      return {
        success: false,
        status: 'INVALID_PROVIDER',
        error: 'Google Meet meetings do not issue LiveKit tokens. Admission is managed directly by Google Meet.',
      };
    }
    if (!isApprovalEligibleMeetingStatus(actualMeeting.status)) {
      return {
        success: false,
        status: 'MEETING_CLOSED',
        error: 'Cannot admit guests to an ended, cancelled, or non-joinable meeting.',
      };
    }

    // Generate restricted short-lived LiveKit token (2h TTL, role: GUEST, roomAdmin: false)
    // strictly AFTER all auth & state-transition checks and BEFORE conditional DB commit.
    let tokenResult: { token: string; serverUrl: string };
    try {
      tokenResult = await deps.generateGuestToken(record);
      if (!tokenResult?.token || !tokenResult?.serverUrl) {
        throw new Error('Incomplete token payload');
      }
    } catch {
      return {
        success: false,
        status: 'TOKEN_ERROR',
        error: 'Unable to issue guest meeting access credentials.',
      };
    }

    nextRecord.status = 'APPROVED';
    nextRecord.livekitToken = tokenResult.token;
    nextRecord.livekitServerUrl = tokenResult.serverUrl;
    nextRecord.decidedAt = nowIso;
    nextRecord.decidedBy = cleanDeciderUserId;
  } else if (params.decision === 'REJECT') {
    nextRecord.status = 'REJECTED';
    nextRecord.livekitToken = null;
    nextRecord.decidedAt = nowIso;
    nextRecord.decidedBy = cleanDeciderUserId;
  } else if (params.decision === 'REVOKE') {
    nextRecord.status = 'REVOKED';
    nextRecord.livekitToken = null;
    nextRecord.decidedAt = nowIso;
    nextRecord.decidedBy = cleanDeciderUserId;
  }

  // 9. Conditional optimistic-concurrency DB write scoped by (id, tenant_id, meeting_public_id, expectedCurrentStatus)
  let persistRes: AuthoritativePersistResult;
  try {
    persistRes = await deps.persistDecision(
      nextRecord,
      expectedCurrentStatus,
      cleanTenantId,
      actualMeetingPublicId,
      nowIso
    );
  } catch {
    return {
      success: false,
      status: 'PERSISTENCE_ERROR',
      error: 'Unable to persist guest decision.',
    };
  }

  if (!persistRes.ok) {
    return {
      success: false,
      status: persistRes.reason === 'CONFLICT' ? 'CONFLICT' : 'PERSISTENCE_ERROR',
      error:
        persistRes.reason === 'CONFLICT'
          ? 'Guest request was already modified by another operation. Please refresh.'
          : 'Unable to confirm persisted guest decision.',
    };
  }

  if (persistRes.persistedStatus !== transition.targetStatus) {
    return {
      success: false,
      status: 'PERSISTENCE_ERROR',
      error: 'Unable to confirm persisted guest decision.',
    };
  }

  if (persistRes.persistedStatus === 'REVOKED') {
    return {
      success: true,
      status: 'REVOKED',
      revocationScope: 'DB_TOKEN_CLEARED_AND_TERMINAL_ONLY',
    };
  }

  return { success: true, status: persistRes.persistedStatus };
}

/**
 * R-20: Guarded offline-only test runner adapter.
 * Unconditionally refuses execution whenever NODE_ENV === 'production' or deployment
 * production indicators exist — even if CLASPTEK_ENABLE_OFFLINE_TEST_HOOKS=1 is set.
 * Never exported from lib/meetings/guest-requests.ts or any API route.
 */
export async function runGuestDecisionForOfflineTestOnly(
  params: DecideGuestRequestParams,
  deps: DecideGuestRequestDeps,
  env: Record<string, string | undefined> = process.env
): Promise<GuestDecisionResult> {
  if (isProductionOrDeployedRuntime(env)) {
    throw new Error(
      'FORBIDDEN_IN_PRODUCTION: Offline guest decision test seam cannot execute in production or deployed environments.'
    );
  }
  if (env.NODE_ENV !== 'test' && env.CLASPTEK_ENABLE_OFFLINE_TEST_HOOKS !== '1') {
    throw new Error(
      'FORBIDDEN_TEST_HOOK: Offline guest decision test seam requires an explicit non-production test environment.'
    );
  }
  return executeGuestDecisionInternal(params, deps);
}
