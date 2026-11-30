/**
 * lib/meetings/guest-requests.ts — Clasptek Meetings LiveKit Only
 * Production Service Module for External Guest Requests and Waiting Room Lifecycle.
 *
 * Security invariants (Phase 2B.4A.9 — R-14 / R-18 / R-19 / R-20; DEC-63-01):
 * - Least-privilege host authorization: strictly Super Admin (tenant-scoped) or
 *   Facilitator explicitly assigned to the actual meeting (meetings.facilitator_id
 *   OR cohorts.lead_facilitator_id). Finance Manager, Finance Staff, Finance Viewer,
 *   Staff, Student, and unknown roles are DENIED.
 * - PostgreSQL (`public.meeting_guest_requests`) is the sole authoritative store.
 * - Strict state-transition validation & conditional optimistic concurrency
 *   (.eq('status', expectedCurrentStatus)) via internal guest-decision-core.ts.
 * - Google Meet guest LiveKit waiting-room approval fails closed with INVALID_PROVIDER.
 * - ZERO test-only dependency-injection hooks are exported from this module (R-20).
 */

import crypto from 'crypto';
import { createSupabaseServiceClient, createServerClient } from '@/lib/supabase/server';
import { getSFUService } from '@/lib/meetings/sfu';
import {
  PERMITTED_GUEST_HOST_ROLES,
  executeGuestDecisionInternal,
  isApprovalEligibleMeetingStatus,
  isPublicTokenParticipantAccess,
  mapDbRowToGuestDecisionMeeting,
  type AuthoritativeReadResult,
  type DecideGuestRequestDeps,
  type DecideGuestRequestParams,
  type GuestDecisionActualMeeting,
  type GuestDecisionResult,
  type GuestRequestRecord,
  type GuestRequestStatus,
} from '@/lib/meetings/guest-decision-core';

export {
  PERMITTED_GUEST_HOST_ROLES,
  isApprovalEligibleMeetingStatus,
  isPublicTokenParticipantAccess,
  mapDbRowToGuestDecisionMeeting,
  type AuthoritativeReadResult,
  type DecideGuestRequestParams,
  type GuestDecisionActualMeeting,
  type GuestDecisionResult,
  type GuestRequestRecord,
  type GuestRequestStatus,
};

function generateId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function generateSecureToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function mapGuestRequestRow(data: Record<string, unknown>): GuestRequestRecord {
  return {
    id: String(data.id),
    tenantId: String(data.tenant_id),
    meetingId: String(data.meeting_id),
    meetingPublicId: String(data.meeting_public_id),
    guestName: String(data.guest_name),
    guestEmail: String(data.guest_email),
    guestOrganization: (data.guest_organization as string | null) ?? null,
    status: data.status as GuestRequestStatus,
    requestToken: String(data.request_token ?? ''),
    livekitToken: (data.livekit_token as string | null) ?? null,
    livekitServerUrl: (data.livekit_server_url as string | null) ?? null,
    requestedAt: String(data.requested_at),
    decidedAt: (data.decided_at as string | null) ?? null,
    decidedBy: (data.decided_by as string | null) ?? null,
    expiresAt: String(data.expires_at),
  };
}

/**
 * R-14C: Shared facilitator-assignment check used identically by BOTH
 * GET /api/meetings/guest/requests and POST /api/meetings/guest/decision.
 */
export async function checkFacilitatorMeetingAssignment(
  userId: string,
  tenantId: string,
  meeting: Pick<GuestDecisionActualMeeting, 'tenantId' | 'facilitatorId' | 'cohortId'>
): Promise<AuthoritativeReadResult<boolean>> {
  const cleanUserId = String(userId || '').trim();
  const cleanTenantId = String(tenantId || '').trim();
  if (!cleanUserId || !cleanTenantId || meeting.tenantId !== cleanTenantId) {
    return { ok: true, data: false };
  }

  try {
    const supabase = createSupabaseServiceClient();
    const { data: pers, error: persErr } = await supabase
      .from('personnel')
      .select('id')
      .eq('user_id', cleanUserId)
      .eq('tenant_id', cleanTenantId)
      .maybeSingle();

    if (persErr) {
      return { ok: false, error: 'Unable to verify facilitator personnel assignment.' };
    }

    const persId = pers?.id;
    if (!persId) {
      return { ok: true, data: false };
    }

    if (meeting.facilitatorId && meeting.facilitatorId === persId) {
      return { ok: true, data: true };
    }

    if (meeting.cohortId) {
      const { data: assignedCohort, error: cohortErr } = await supabase
        .from('cohorts')
        .select('id')
        .eq('id', meeting.cohortId)
        .eq('lead_facilitator_id', persId)
        .eq('tenant_id', cleanTenantId)
        .maybeSingle();

      if (cohortErr) {
        return { ok: false, error: 'Unable to verify cohort facilitator assignment.' };
      }

      if (assignedCohort) {
        return { ok: true, data: true };
      }
    }

    return { ok: true, data: false };
  } catch {
    return { ok: false, error: 'Unable to verify facilitator assignment.' };
  }
}

/**
 * R-14A / R-14C: Shared host authorization gate for guest-request listing & decisions.
 */
export async function authorizeMeetingGuestHost(
  params: {
    userId: string;
    role: string;
    tenantId: string;
    meeting: Pick<GuestDecisionActualMeeting, 'tenantId' | 'facilitatorId' | 'cohortId'>;
  },
  assignmentChecker: typeof checkFacilitatorMeetingAssignment = checkFacilitatorMeetingAssignment
): Promise<{ authorized: boolean; status: 'OK' | 'FORBIDDEN' | 'PERSISTENCE_ERROR'; error?: string }> {
  const cleanRole = String(params.role || '').trim();
  const cleanTenantId = String(params.tenantId || '').trim();
  const cleanUserId = String(params.userId || '').trim();

  if (!cleanUserId || !cleanTenantId || params.meeting.tenantId !== cleanTenantId) {
    return {
      authorized: false,
      status: 'FORBIDDEN',
      error: 'You are not authorized to access guest requests for this meeting.',
    };
  }

  if (!PERMITTED_GUEST_HOST_ROLES.has(cleanRole)) {
    return {
      authorized: false,
      status: 'FORBIDDEN',
      error: 'Only meeting facilitators and Super Admins can manage meeting guest requests.',
    };
  }

  if (cleanRole === 'Super Admin') {
    return { authorized: true, status: 'OK' };
  }

  const assignedRes = await assignmentChecker(cleanUserId, cleanTenantId, params.meeting);
  if (!assignedRes.ok) {
    return {
      authorized: false,
      status: 'PERSISTENCE_ERROR',
      error: 'Unable to verify meeting facilitator authorization.',
    };
  }

  if (!assignedRes.data) {
    return {
      authorized: false,
      status: 'FORBIDDEN',
      error: 'You are not assigned as facilitator for this meeting or its cohort.',
    };
  }

  return { authorized: true, status: 'OK' };
}

/**
 * R-19A: Create a pending guest request with confirmed durable PostgreSQL persistence.
 * Never returns requestId or requestToken unless the DB insert is confirmed.
 */
export async function createGuestRequest(params: {
  tenantId: string;
  meetingId: string;
  meetingPublicId: string;
  guestName: string;
  guestEmail: string;
  guestOrganization?: string | null;
}): Promise<{ success: boolean; requestId: string; requestToken: string; error?: string }> {
  const id = generateId('greq');
  const requestToken = generateSecureToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 4 * 3600000).toISOString();

  const record: GuestRequestRecord = {
    id,
    tenantId: params.tenantId,
    meetingId: params.meetingId,
    meetingPublicId: params.meetingPublicId,
    guestName: params.guestName.trim(),
    guestEmail: params.guestEmail.trim().toLowerCase(),
    guestOrganization: params.guestOrganization ? params.guestOrganization.trim() : null,
    status: 'PENDING',
    requestToken,
    livekitToken: null,
    livekitServerUrl: null,
    requestedAt: now.toISOString(),
    decidedAt: null,
    decidedBy: null,
    expiresAt,
  };

  try {
    const supabase = createSupabaseServiceClient();
    const { data, error } = await supabase
      .from('meeting_guest_requests')
      .insert({
        id: record.id,
        tenant_id: record.tenantId,
        meeting_id: record.meetingId,
        meeting_public_id: record.meetingPublicId,
        guest_name: record.guestName,
        guest_email: record.guestEmail,
        guest_organization: record.guestOrganization,
        status: record.status,
        request_token: record.requestToken,
        requested_at: record.requestedAt,
        expires_at: record.expiresAt,
      })
      .select('id')
      .single();

    if (error || !data || data.id !== record.id) {
      return {
        success: false,
        requestId: '',
        requestToken: '',
        error: 'Unable to create guest admission request.',
      };
    }

    return { success: true, requestId: id, requestToken };
  } catch {
    return {
      success: false,
      requestId: '',
      requestToken: '',
      error: 'Unable to create guest admission request.',
    };
  }
}

/**
 * R-19B: Authoritative guest request lookup that cleanly distinguishes
 * a database query failure (`ok: false`) from a genuine missing record (`ok: true, data: null`).
 */
export async function lookupGuestRequestByToken(
  requestId: string,
  requestToken: string
): Promise<AuthoritativeReadResult<GuestRequestRecord>> {
  const cleanId = String(requestId || '').trim();
  const cleanToken = String(requestToken || '').trim();
  if (!cleanId || !cleanToken) {
    return { ok: true, data: null };
  }

  try {
    const supabase = createSupabaseServiceClient();
    const { data, error } = await supabase
      .from('meeting_guest_requests')
      .select('*')
      .eq('id', cleanId)
      .eq('request_token', cleanToken)
      .maybeSingle();

    if (error) {
      return { ok: false, error: 'Unable to query guest access status.' };
    }

    if (!data) {
      return { ok: true, data: null };
    }

    return { ok: true, data: mapGuestRequestRow(data as Record<string, unknown>) };
  } catch {
    return { ok: false, error: 'Unable to query guest access status.' };
  }
}

/**
 * Legacy helper retained for compatibility; returns null on missing or error.
 * Prefer lookupGuestRequestByToken() for HTTP routes requiring 500 vs 404 separation.
 */
export async function getGuestRequestByToken(
  requestId: string,
  requestToken: string
): Promise<GuestRequestRecord | null> {
  const res = await lookupGuestRequestByToken(requestId, requestToken);
  return res.ok ? res.data : null;
}

/**
 * List guest requests for a meeting (Host view).
 * Queries strictly non-secret columns from PostgreSQL via authenticated client.
 */
export async function listGuestRequestsForMeeting(
  meetingPublicId: string,
  tenantId: string
): Promise<{ ok: true; requests: GuestRequestRecord[] } | { ok: false; error: string }> {
  try {
    const supabase = await createServerClient();
    const { data, error } = await supabase
      .from('meeting_guest_requests')
      .select(
        'id, tenant_id, meeting_id, meeting_public_id, guest_name, guest_email, guest_organization, status, requested_at, decided_at, decided_by, expires_at'
      )
      .eq('meeting_public_id', meetingPublicId)
      .eq('tenant_id', tenantId)
      .order('requested_at', { ascending: false });

    if (error) {
      return { ok: false, error: 'Unable to load guest requests for this meeting.' };
    }

    const rows = Array.isArray(data)
      ? data.map((row) =>
          mapGuestRequestRow({
            ...(row as Record<string, unknown>),
            request_token: '',
            livekit_token: null,
            livekit_server_url: null,
          })
        )
      : [];

    return { ok: true, requests: rows };
  } catch {
    return { ok: false, error: 'Unable to load guest requests for this meeting.' };
  }
}

/**
 * Production Host Decision entry point: APPROVE, REJECT, or REVOKE.
 * Uses PostgreSQL as the sole authoritative store with conditional optimistic concurrency.
 */
export async function decideGuestRequest(
  params: DecideGuestRequestParams
): Promise<GuestDecisionResult> {
  const defaultDeps: DecideGuestRequestDeps = {
    async loadRequest(requestId, tenantId) {
      try {
        const supabase = createSupabaseServiceClient();
        const { data, error } = await supabase
          .from('meeting_guest_requests')
          .select('*')
          .eq('id', requestId)
          .eq('tenant_id', tenantId)
          .maybeSingle();

        if (error) {
          return { ok: false, error: 'Database read error loading guest request.' };
        }

        if (!data) {
          return { ok: true, data: null };
        }

        return { ok: true, data: mapGuestRequestRow(data as Record<string, unknown>) };
      } catch {
        return { ok: false, error: 'Unexpected error loading guest request.' };
      }
    },

    async loadMeeting(meetingPublicId, tenantId) {
      const cleanPublicId = String(meetingPublicId || '').trim();
      const cleanTenant = String(tenantId || '').trim();
      if (!cleanPublicId || !cleanTenant) {
        return { ok: true, data: null };
      }

      try {
        // F-39A-01 / F-39C-02: Query authoritative raw meetings columns directly using the
        // validated tenantId passed from executeGuestDecisionInternal (never closing over raw
        // params.tenantId and bypassing display fallback coercion in mapDbRowToMeeting).
        const supabase = createSupabaseServiceClient();
        const { data, error } = await supabase
          .from('meetings')
          .select(
            'id, tenant_id, public_id, participant_access, facilitator_id, cohort_id, provider, status, deleted_at'
          )
          .eq('public_id', cleanPublicId)
          .eq('tenant_id', cleanTenant)
          .is('deleted_at', null)
          .maybeSingle();

        if (error) {
          return { ok: false, error: 'Database read error loading associated meeting.' };
        }
        if (!data) {
          return { ok: true, data: null };
        }

        return {
          ok: true,
          data: mapDbRowToGuestDecisionMeeting(data as Record<string, unknown>),
        };
      } catch {
        return { ok: false, error: 'Unexpected error loading associated meeting.' };
      }
    },

    async isFacilitatorAssignedToMeeting(deciderUserId, tenantId, meeting) {
      return checkFacilitatorMeetingAssignment(deciderUserId, tenantId, meeting);
    },

    async generateGuestToken(record) {
      const sfu = getSFUService();
      return sfu.generateParticipantToken({
        roomId: record.meetingPublicId,
        participantId: `guest_${record.id}`,
        participantName: `${record.guestName} (Guest)`,
        isHost: false,
        role: 'GUEST',
        ttlSeconds: 2 * 60 * 60,
        canPublish: true,
      });
    },

    async persistDecision(record, expectedCurrentStatus, tenantId, meetingPublicId, updatedAt) {
      try {
        const supabase = createSupabaseServiceClient();
        const { data, error } = await supabase
          .from('meeting_guest_requests')
          .update({
            status: record.status,
            livekit_token: record.livekitToken,
            livekit_server_url: record.livekitServerUrl,
            decided_at: record.decidedAt,
            decided_by: record.decidedBy,
            updated_at: updatedAt,
          })
          .eq('id', record.id)
          .eq('tenant_id', tenantId)
          .eq('meeting_public_id', meetingPublicId)
          .eq('status', expectedCurrentStatus)
          .select('id, status')
          .maybeSingle();

        if (error) {
          return {
            ok: false,
            reason: 'PERSISTENCE_ERROR',
            error: 'Failed to persist guest decision in PostgreSQL.',
          };
        }

        // R-18B: Zero affected rows means the request state changed concurrently
        if (!data || data.id !== record.id) {
          return {
            ok: false,
            reason: 'CONFLICT',
            error: 'Guest request state changed concurrently.',
          };
        }

        const persistedStatus = data.status as 'APPROVED' | 'REJECTED' | 'REVOKED';
        if (!['APPROVED', 'REJECTED', 'REVOKED'].includes(persistedStatus)) {
          return {
            ok: false,
            reason: 'PERSISTENCE_ERROR',
            error: 'Unexpected persisted guest decision status.',
          };
        }

        return { ok: true, persistedStatus };
      } catch {
        return {
          ok: false,
          reason: 'PERSISTENCE_ERROR',
          error: 'Unexpected persistence error.',
        };
      }
    },
  };

  return executeGuestDecisionInternal(params, defaultDeps);
}
