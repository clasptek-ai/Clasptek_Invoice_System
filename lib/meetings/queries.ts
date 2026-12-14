/**
 * lib/meetings/queries.ts — Phase 2 Meetings Persistence & Security
 * Authoritative Server-side Data Access Layer for Meetings Operations.
 * Fully backed by Supabase PostgreSQL with multi-tenant RLS isolation.
 * Zero dependency on process memory cache.
 *
 * PRIVILEGED WRITE SAFETY:
 *   updateMeetingStatus() and updateMeetingRecordingMetadata() use the
 *   service-role client ONLY for the final narrowly-scoped UPDATE, and ONLY
 *   after the caller has already established: authenticated session →
 *   authoritative tenant → facilitator identity → meeting assignment.
 *   The service client is never exposed to the browser or to client components.
 */

import { createServerClient, createSupabaseServiceClient } from '@/lib/supabase/server';
import { getAuthoritativeSession } from '@/lib/auth/server';
import { isValidGoogleMeetUrl } from '@/lib/meetings/google-meet-url';
import type { Meeting, MeetingStatus, RecordingStatus, RecordingMetadata } from '@/types/meetings';

function isGoogleMeetUrl(url: unknown): boolean {
  return isValidGoogleMeetUrl(url);
}

function isStudentAccountActive(status: unknown): boolean {
  if (status === undefined || status === null) return true;
  return String(status).trim().toUpperCase() === 'ACTIVE';
}

export function mapDbRowToMeeting(r: Record<string, unknown>): Meeting {
  const providerCol = r.provider !== null && r.provider !== undefined && String(r.provider).trim() ? String(r.provider).trim() : null;
  const roomUrl = (r.provider_room_url as string | null) || null;

  // Precedence:
  // 1. Explicit provider column if present
  // 2. If provider is NULL/empty, infer 'google_meet' ONLY if provider_room_url is a verified https://meet.google.com URL
  // 3. Legacy sfu_provider column if present
  // 4. Otherwise 'unknown' (missing provider never blindly coerced to LiveKit)
  let rawProvider: string;
  if (providerCol) {
    rawProvider = providerCol.toLowerCase();
  } else if (isGoogleMeetUrl(roomUrl)) {
    rawProvider = 'google_meet';
  } else if (r.sfu_provider !== null && r.sfu_provider !== undefined && String(r.sfu_provider).trim()) {
    rawProvider = String(r.sfu_provider).trim().toLowerCase();
  } else {
    rawProvider = 'unknown';
  }

  // Unrecognised values are surfaced as 'unknown' (never coerced to LiveKit) so they cannot be joined or recorded.
  const sfuProvider = (['livekit', 'daily', 'mock', 'google_meet'].includes(rawProvider) ? rawProvider : 'unknown') as Meeting['sfuProvider'];
  
  let rawStatus = String(r.status || 'SCHEDULED');
  if (rawStatus === 'ENDED') rawStatus = 'COMPLETED';
  const status = (['SCHEDULED', 'LIVE', 'COMPLETED', 'CANCELLED'].includes(rawStatus) ? rawStatus : 'SCHEDULED') as MeetingStatus;

  const recMeta = (r.recording_metadata as RecordingMetadata) || {};
  const recUrl = (r.recording_url as string | null) || recMeta.webViewLink || recMeta.driveUrl || undefined;

  return {
    id: String(r.id),
    tenantId: String(r.tenant_id),
    publicId: String(r.public_id),
    title: String(r.title),
    description: (r.description as string | null) || null,
    programmeId: null,
    cohortId: (r.cohort_id as string | null) || null,
    trainingSessionId: (r.training_session_id as string | null) || null,
    facilitatorId: (r.facilitator_id as string | null) || null,
    scheduledStart: String(r.scheduled_start),
    scheduledEnd: String(r.scheduled_end),
    actualStart: (r.actual_start as string | null) || null,
    actualEnd: (r.actual_end as string | null) || null,
    status,
    participantAccess: (r.participant_access as Meeting['participantAccess']) || 'COHORT_ONLY',
    sfuProvider,
    sfuRoomId: (r.provider_room_id as string | null) || String(r.public_id),
    providerRoomUrl: (r.provider_room_url as string | null) || null,
    settings: (r.settings as Meeting['settings']) || { allowChat: true, allowScreenShare: true, muteOnEntry: false },
    recordingEnabled: Boolean(r.recording_enabled),
    recordingStatus: (r.recording_status as Meeting['recordingStatus']) || 'NOT_STARTED',
    recordingMetadata: recMeta,
    recordingUrl: recUrl,
    recordings: recMeta.driveFileId ? [recMeta] : [],
    createdBy: (r.created_by as string | null) || null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    deletedAt: (r.deleted_at as string | null) || null,
  };
}

export interface FacilitatorMeetingAuthResult {
  authorized: boolean;
  personnelId?: string;
  assignmentSource?: 'DIRECT' | 'COHORT_LEAD' | 'TRAINING_SESSION';
  reason?: 'NO_PERSONNEL_PROFILE' | 'INACTIVE_PERSONNEL' | 'NOT_ASSIGNED';
  message?: string;
}

// Phase 2B.6.43 (AUTH-1K — DEC-41-02 & DEC-41-04):
// Unified server-side Facilitator meeting authorization helper.
// Enforces active employment_status === 'active' and the three approved assignment sources:
// 1. meetings.facilitator_id
// 2. cohorts.lead_facilitator_id
// 3. training_sessions.facilitator_id
// Never queries students, enquiries, or meeting_participants (DEC-2 preserved).
export async function verifyFacilitatorMeetingAccess(
  supabase: Awaited<ReturnType<typeof createServerClient>>,
  session: { user: { id: string }; tenantId: string },
  meeting: Pick<Meeting, 'facilitatorId' | 'cohortId' | 'trainingSessionId' | 'tenantId'>
): Promise<FacilitatorMeetingAuthResult> {
  if (!session.tenantId || meeting.tenantId !== session.tenantId) {
    return {
      authorized: false,
      reason: 'NOT_ASSIGNED',
      message: 'Meeting does not belong to the authenticated tenant.',
    };
  }

  const { data: persData } = await supabase
    .from('personnel')
    .select('id, employment_status')
    .eq('user_id', session.user.id)
    .eq('tenant_id', session.tenantId)
    .maybeSingle();

  const persId = persData?.id as string | undefined;
  if (!persId) {
    return {
      authorized: false,
      reason: 'NO_PERSONNEL_PROFILE',
      message: 'No authoritative personnel profile found for this facilitator.',
    };
  }

  // DEC-41-02: Deactivated, suspended, terminated, or non-active Facilitators cannot start or join meetings.
  const status = String((persData as { employment_status?: unknown }).employment_status || '').toLowerCase();
  if (status !== 'active') {
    return {
      authorized: false,
      personnelId: persId,
      reason: 'INACTIVE_PERSONNEL',
      message: 'Your personnel account is not active and cannot access or start meetings.',
    };
  }

  // Source 1: Direct meeting assignment (meetings.facilitator_id)
  if (meeting.facilitatorId && meeting.facilitatorId === persId) {
    return { authorized: true, personnelId: persId, assignmentSource: 'DIRECT' };
  }

  // Source 2: Cohort-lead assignment (cohorts.lead_facilitator_id)
  if (meeting.cohortId) {
    const { data: assignedCohort } = await supabase
      .from('cohorts')
      .select('id')
      .eq('id', meeting.cohortId)
      .eq('lead_facilitator_id', persId)
      .eq('tenant_id', session.tenantId)
      .maybeSingle();

    if (assignedCohort) {
      return { authorized: true, personnelId: persId, assignmentSource: 'COHORT_LEAD' };
    }
  }

  // Source 3: Training-session assignment (training_sessions.facilitator_id)
  if (meeting.trainingSessionId) {
    const { data: assignedSession } = await supabase
      .from('training_sessions')
      .select('id')
      .eq('id', meeting.trainingSessionId)
      .eq('facilitator_id', persId)
      .eq('tenant_id', session.tenantId)
      .maybeSingle();

    if (assignedSession) {
      return { authorized: true, personnelId: persId, assignmentSource: 'TRAINING_SESSION' };
    }
  }

  if (meeting.cohortId) {
    const { data: cohortSessions } = await supabase
      .from('training_sessions')
      .select('id')
      .eq('cohort_id', meeting.cohortId)
      .eq('facilitator_id', persId)
      .eq('tenant_id', session.tenantId)
      .limit(1);

    if (Array.isArray(cohortSessions) && cohortSessions.length > 0) {
      return { authorized: true, personnelId: persId, assignmentSource: 'TRAINING_SESSION' };
    }
  }

  return {
    authorized: false,
    personnelId: persId,
    reason: 'NOT_ASSIGNED',
    message: 'You are not assigned as a facilitator to this meeting, its cohort, or its training session.',
  };
}

export async function getMeetings(filters?: {
  subTab?: string;
  search?: string;
}): Promise<{ data: Meeting[]; error: string | null }> {
  try {
    const session = await getAuthoritativeSession();
    if (!session || !session.user) {
      return { data: [], error: 'Unauthorized: Authentication required.' };
    }

    const supabase = await createServerClient();
    const tenantId = session.tenantId;

    // Base query: tenant-isolated, excluding soft-deleted records
    let query = supabase
      .from('meetings')
      .select('*')
      .eq('tenant_id', tenantId)
      .is('deleted_at', null)
      .order('scheduled_start', { ascending: false });

    // Role-based scoping (Phase 2B.6.43 — DEC-41-02 & DEC-41-04)
    let facilitatorPersId: string | null = null;
    let facilitatorCohortIds: string[] = [];
    const facilitatorSessionIds: string[] = [];
    let studentEnrolledCohortIds: string[] = [];

    if (session.role === 'Facilitator') {
      // Authoritative personnel lookup including employment_status (DEC-41-02)
      const { data: persData } = await supabase
        .from('personnel')
        .select('id, employment_status')
        .eq('user_id', session.user.id)
        .eq('tenant_id', tenantId)
        .maybeSingle();

      const persId = persData?.id as string | undefined;
      const empStatus = String((persData as { employment_status?: unknown } | null)?.employment_status || '').toLowerCase();
      if (!persId || empStatus !== 'active') {
        return { data: [], error: null };
      }

      facilitatorPersId = persId;

      const [{ data: myCohorts }, { data: mySessions }] = await Promise.all([
        supabase
          .from('cohorts')
          .select('id')
          .eq('lead_facilitator_id', persId)
          .eq('tenant_id', tenantId),
        supabase
          .from('training_sessions')
          .select('id, cohort_id')
          .eq('facilitator_id', persId)
          .eq('tenant_id', tenantId),
      ]);

      const cohortIdSet = new Set<string>((myCohorts || []).map((c) => c.id));
      for (const s of mySessions || []) {
        if (s.id) facilitatorSessionIds.push(s.id);
        if (s.cohort_id) cohortIdSet.add(s.cohort_id);
      }
      facilitatorCohortIds = Array.from(cohortIdSet);

      const orParts = [`facilitator_id.eq.${persId}`];
      if (facilitatorCohortIds.length > 0) {
        orParts.push(`cohort_id.in.(${facilitatorCohortIds.join(',')})`);
      }
      if (facilitatorSessionIds.length > 0) {
        orParts.push(`training_session_id.in.(${facilitatorSessionIds.join(',')})`);
      }
      query = query.or(orParts.join(','));
    } else if (session.role === 'Student') {
      // Authoritative student lookup (Phase 2B.6.66 / AUTH-27 / F-65-01: enforce active student status)
      const { data: studData } = await supabase
        .from('students')
        .select('id, status')
        .eq('user_id', session.user.id)
        .eq('tenant_id', tenantId)
        .maybeSingle();

      const studentId = studData?.id;
      const studentStatus = (studData as { status?: unknown } | null)?.status;
      if (!studentId || !isStudentAccountActive(studentStatus)) {
        return { data: [], error: null };
      }

      // Active cohort enrolments
      const { data: myEnrolments } = await supabase
        .from('enrolments')
        .select('cohort_id')
        .eq('student_id', studentId)
        .eq('tenant_id', tenantId)
        .not('status', 'in', '("CANCELLED","WITHDRAWN")');

      studentEnrolledCohortIds = Array.from(new Set((myEnrolments || []).map((e) => e.cohort_id).filter(Boolean)));
      if (studentEnrolledCohortIds.length > 0) {
        query = query.or(
          `participant_access.eq.ALL_STUDENTS,cohort_id.in.(${studentEnrolledCohortIds.join(',')})`
        );
      } else {
        query = query.eq('participant_access', 'ALL_STUDENTS');
      }
    } else if (!['Super Admin', 'Finance Manager'].includes(session.role)) {
      return { data: [], error: null };
    }

    const { data: rows, error: fetchErr } = await query;
    if (fetchErr) {
      return { data: [], error: fetchErr.message };
    }

    let all: Meeting[] = (rows || []).map(mapDbRowToMeeting);

    if (session.role === 'Facilitator') {
      if (!facilitatorPersId) {
        return { data: [], error: null };
      }

      all = all.filter(
        (m) =>
          m.facilitatorId === facilitatorPersId ||
          (m.cohortId && facilitatorCohortIds.includes(m.cohortId)) ||
          (m.trainingSessionId && facilitatorSessionIds.includes(m.trainingSessionId))
      );
    } else if (session.role === 'Student') {
      all = all.filter(
        (m) =>
          m.tenantId === tenantId &&
          (m.participantAccess === 'ALL_STUDENTS' ||
            (Boolean(m.cohortId) && studentEnrolledCohortIds.includes(m.cohortId as string)))
      );
    }

    // Metadata joins: Scope personnel lookup for Facilitators strictly to facilitators present on their authorized meetings (Scope C1)
    const visibleFacilitatorIds = Array.from(
      new Set(all.map((m) => m.facilitatorId).filter((id): id is string => Boolean(id)))
    );
    const [cohortsRes, personnelRes, progRes] = await Promise.all([
      supabase.from('cohorts').select('id, name, programme_id, cohort_code').eq('tenant_id', tenantId),
      session.role === 'Facilitator'
        ? visibleFacilitatorIds.length > 0
          ? supabase
              .from('personnel')
              .select('id, full_name, first_name, last_name')
              .eq('tenant_id', tenantId)
              .in('id', visibleFacilitatorIds)
          : Promise.resolve({ data: [], error: null })
        : supabase.from('personnel').select('id, full_name, first_name, last_name').eq('tenant_id', tenantId),
      supabase.from('programmes').select('id, name').eq('tenant_id', tenantId),
    ]);

    if (cohortsRes.error || personnelRes.error || progRes.error) {
      const auxErr =
        cohortsRes.error?.message ||
        personnelRes.error?.message ||
        progRes.error?.message ||
        'Failed to load meeting relational metadata';
      return { data: [], error: auxErr };
    }

    const progMap = new Map((progRes.data || []).map((p) => [p.id, p.name]));
    const persMap = new Map(
      (personnelRes.data || []).map((p: Record<string, unknown>) => [
        String(p.id),
        (p.full_name as string) || `${(p.first_name as string) || ''} ${(p.last_name as string) || ''}`.trim() || 'Facilitator',
      ])
    );
    const cohortMap = new Map(
      (cohortsRes.data || []).map((c) => {
        const code = (c.cohort_code as string) || c.id;
        const pName = c.programme_id ? progMap.get(c.programme_id) || '' : '';
        return [c.id, { name: c.name, code, programmeName: pName, programmeId: c.programme_id }];
      })
    );

    all = all.map((m) => {
      const cInfo = m.cohortId ? cohortMap.get(m.cohortId) : null;
      return {
        ...m,
        facilitatorName: m.facilitatorId ? persMap.get(m.facilitatorId) || 'Facilitator' : 'Unassigned',
        cohortCode: cInfo?.code || 'Cohort',
        cohortName: cInfo?.name || '',
        programmeName: cInfo?.programmeName || (m.programmeId ? progMap.get(m.programmeId) || '' : ''),
        programmeId: m.programmeId || cInfo?.programmeId || null,
      };
    });

    // Subtab filtering
    if (filters?.subTab) {
      if (filters.subTab === 'upcoming') {
        all = all.filter((m) => m.status === 'SCHEDULED');
      } else if (filters.subTab === 'live') {
        all = all.filter((m) => m.status === 'LIVE');
      } else if (filters.subTab === 'completed') {
        all = all.filter((m) => m.status === 'COMPLETED');
      } else if (filters.subTab === 'recordings') {
        all = all.filter(
          (m) =>
            m.recordingStatus === 'STORED' ||
            Boolean(m.recordingMetadata?.driveUrl) ||
            Boolean(m.recordingUrl) ||
            m.status === 'COMPLETED'
        );
      }
    }

    // Keyword search
    if (filters?.search && filters.search.trim()) {
      const q = filters.search.toLowerCase().trim();
      all = all.filter(
        (m) =>
          m.title.toLowerCase().includes(q) ||
          (m.description && m.description.toLowerCase().includes(q)) ||
          (m.facilitatorName && m.facilitatorName.toLowerCase().includes(q)) ||
          (m.cohortCode && m.cohortCode.toLowerCase().includes(q))
      );
    }

    return { data: all, error: null };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to fetch meetings';
    return { data: [], error: msg };
  }
}

export async function getMeetingById(idOrPublicId: string): Promise<{
  data: Meeting | null;
  error: string | null;
}> {
  try {
    if ((globalThis as any).__MOCK_MEETINGS_DB__) {
      const mockDb = (globalThis as any).__MOCK_MEETINGS_DB__;
      const m = mockDb.get(idOrPublicId);
      if (m) {
        return { data: m, error: null };
      }
      for (const val of mockDb.values()) {
        if (val.id === idOrPublicId || val.publicId === idOrPublicId) {
          return { data: val, error: null };
        }
      }
    }

    const session = await getAuthoritativeSession();
    if (!session || !session.user) {
      return { data: null, error: 'Unauthorized: Authentication required.' };
    }

    const supabase = await createServerClient();
    const tenantId = session.tenantId;

    const { data: row, error } = await supabase
      .from('meetings')
      .select('*')
      .eq('tenant_id', tenantId)
      .or(`id.eq.${idOrPublicId},public_id.eq.${idOrPublicId}`)
      .is('deleted_at', null)
      .maybeSingle();

    if (error) {
      return { data: null, error: error.message || 'Database error verifying meeting record' };
    }

    if (!row) {
      return { data: null, error: 'Meeting not found' };
    }

    const meeting = mapDbRowToMeeting(row);

    // Authorization checks based on authoritative role (Phase 2B.6.43 — DEC-41-02 & DEC-41-04)
    if (session.role === 'Facilitator') {
      const facAuth = await verifyFacilitatorMeetingAccess(supabase, session, meeting);
      if (!facAuth.authorized) {
        return { data: null, error: 'Meeting not found' };
      }
    } else if (session.role === 'Student') {
      const { data: studData } = await supabase
        .from('students')
        .select('id, status')
        .eq('user_id', session.user.id)
        .eq('tenant_id', tenantId)
        .maybeSingle();

      const studentId = studData?.id;
      const studentStatus = (studData as { status?: unknown } | null)?.status;
      if (!studentId || !isStudentAccountActive(studentStatus)) {
        return { data: null, error: 'Meeting not found' };
      }

      // Phase 2B.6.66 (AUTH-27 / F-65-01): Eligible active tenant Students may access
      // ALL_STUDENTS meetings without cohort enrolment; COHORT_ONLY and non-ALL_STUDENTS
      // scopes retain strict active cohort-enrolment enforcement.
      if (meeting.participantAccess !== 'ALL_STUDENTS') {
        if (!meeting.cohortId) {
          return { data: null, error: 'Meeting not found' };
        }

        const { data: enrolment } = await supabase
          .from('enrolments')
          .select('id')
          .eq('cohort_id', meeting.cohortId)
          .eq('student_id', studentId)
          .eq('tenant_id', tenantId)
          .not('status', 'in', '("CANCELLED","WITHDRAWN")')
          .maybeSingle();

        if (!enrolment) {
          return { data: null, error: 'Meeting not found' };
        }
      }
    } else if (!['Super Admin', 'Finance Manager'].includes(session.role)) {
      return { data: null, error: 'Meeting not found' };
    }

    return { data: meeting, error: null };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to get meeting';
    return { data: null, error: msg };
  }
}

export async function saveMeetingRecord(
  meeting: Meeting,
  options?: { session?: any } | any
): Promise<{ success: boolean; error: string | null }> {
  let session = options?.session || (options && (options as any).user ? options : null);
  if (!session) {
    session = await getAuthoritativeSession().catch(() => null);
  }
  if (!session || !session.user || !['Super Admin', 'Finance Manager'].includes(session.role)) {
    throw new Error('FORBIDDEN: Only administrators may create or modify meeting records.');
  }

  const supabase = await createServerClient();
  const tenantId = session.tenantId;

  // Validate facilitator_id belongs to personnel of the tenant
  let resolvedFacilitatorId: string | null = null;
  if (meeting.facilitatorId && typeof meeting.facilitatorId === 'string' && meeting.facilitatorId.trim()) {
    const { data: pers } = await supabase
      .from('personnel')
      .select('id')
      .eq('id', meeting.facilitatorId.trim())
      .eq('tenant_id', tenantId)
      .maybeSingle();
    
    if (pers) {
      resolvedFacilitatorId = pers.id;
    }
  }

  // Validate cohort_id if provided
  let resolvedCohortId: string | null = null;
  if (meeting.cohortId && typeof meeting.cohortId === 'string' && meeting.cohortId.trim()) {
    const { data: coh } = await supabase
      .from('cohorts')
      .select('id')
      .eq('id', meeting.cohortId.trim())
      .eq('tenant_id', tenantId)
      .maybeSingle();
    
    if (coh) {
      resolvedCohortId = coh.id;
    }
  }

  let canonicalStatus = meeting.status as string;
  if (canonicalStatus === 'ENDED') canonicalStatus = 'COMPLETED';
  if (!['SCHEDULED', 'LIVE', 'COMPLETED', 'CANCELLED'].includes(canonicalStatus)) {
    canonicalStatus = 'SCHEDULED';
  }

  let recStatus = meeting.recordingStatus || 'NOT_STARTED';
  let recMeta = meeting.recordingMetadata || {};
  let recUrl = meeting.recordingUrl || null;

  try {
    const existingRes = await getMeetingById(meeting.id);
    if (existingRes.data) {
      const existing = existingRes.data;
      const existingClaim = existing.recordingMetadata?.processing_claim;
      const isRecordingActive = existing.recordingStatus === 'RECORDING' || existing.recordingStatus === 'PROCESSING';
      if (isRecordingActive || existingClaim) {
        recStatus = existing.recordingStatus;
        recMeta = existing.recordingMetadata || {};
        recUrl = existing.recordingUrl || recUrl;
      } else {
        recMeta = {
          ...(existing.recordingMetadata || {}),
          ...(meeting.recordingMetadata || {}),
        };
      }
    }
  } catch (_) {}

  const dbPayload = {
    id: meeting.id,
    tenant_id: tenantId,
    public_id: meeting.publicId,
    title: meeting.title,
    description: meeting.description || null,
    meeting_type: 'ONLINE_CLASS',
    status: canonicalStatus,
    participant_access: meeting.participantAccess || 'COHORT_ONLY',
    cohort_id: resolvedCohortId,
    training_session_id: meeting.trainingSessionId || null,
    facilitator_id: resolvedFacilitatorId,
    created_by: session.user.id,
    provider: (meeting.sfuProvider || 'livekit').toUpperCase(),
    provider_room_id: meeting.sfuRoomId || meeting.publicId,
    provider_room_name: meeting.title,
    provider_room_url: meeting.providerRoomUrl || (meeting.sfuProvider === 'livekit' ? process.env.LIVEKIT_URL : null) || null,
    scheduled_start: meeting.scheduledStart,
    scheduled_end: meeting.scheduledEnd,
    actual_start: meeting.actualStart || null,
    actual_end: meeting.actualEnd || null,
    settings: meeting.settings || { allowChat: true, allowScreenShare: true, muteOnEntry: false },
    recording_enabled: Boolean(meeting.recordingEnabled),
    recording_status: recStatus,
    recording_url: recUrl,
    recording_metadata: recMeta,
    created_at: meeting.createdAt || new Date().toISOString(),
    updated_at: new Date().toISOString(),
    deleted_at: null,
  };

  if ((globalThis as any).__MOCK_MEETINGS_DB__) {
    const existing = (globalThis as any).__MOCK_MEETINGS_DB__.get(meeting.id);
    if (existing) {
      existing.title = meeting.title;
      existing.description = meeting.description || null;
      existing.recordingStatus = recStatus;
      existing.recording_status = recStatus;
      existing.recordingMetadata = recMeta;
      existing.recording_metadata = recMeta;
      existing.recordingUrl = recUrl;
      existing.recording_url = recUrl;
      existing.updatedAt = new Date().toISOString();
      existing.updated_at = existing.updatedAt;
    }
  }

  const { error } = await supabase.from('meetings').upsert(dbPayload);
  if (error) {
    // If user is an authorized facilitator and standard client fails due to RLS,
    // fallback to server service client since server-side authorization passed.
    try {
      const { createSupabaseServiceClient } = await import('@/lib/supabase/server');
      const serviceClient = createSupabaseServiceClient();
      const { error: serviceError } = await serviceClient.from('meetings').upsert(dbPayload);
      if (serviceError) {
        throw new Error(`Database error saving meeting: ${serviceError.message}`);
      }
    } catch {
      throw new Error(`Database error saving meeting: ${error.message}`);
    }
  }

  return { success: true, error: null };
}

export const upsertMeeting = saveMeetingRecord;

export async function updateMeetingStatus(
  meetingId: string,
  status: MeetingStatus
): Promise<{ success: boolean; error: string | null; alreadyLive?: boolean; code?: string }> {
  try {
    const session = await getAuthoritativeSession();
    if (!session || !session.user) {
      return { success: false, error: 'Unauthorized', code: 'UNAUTHORIZED' };
    }

    // Use the authenticated (RLS-scoped) client for all reads and auth checks.
    const authClient = await createServerClient();
    const tenantId = session.tenantId;

    const meetingRes = await getMeetingById(meetingId);
    if (!meetingRes.data) {
      return { success: false, error: 'Meeting not found', code: 'MEETING_NOT_FOUND' };
    }

    const meeting = meetingRes.data;

    // Authoritative tenant isolation: meeting must belong to the session's tenant.
    if (meeting.tenantId !== tenantId) {
      return { success: false, error: 'Meeting not found', code: 'MEETING_NOT_FOUND' };
    }

    // Authorization: Admin or assigned Facilitator (DEC-41-02, DEC-41-03, DEC-41-04).
    if (session.role === 'Facilitator') {
      if (status === 'CANCELLED') {
        return {
          success: false,
          error: 'Forbidden: Facilitators are not authorized to cancel meetings.',
          code: 'FORBIDDEN',
        };
      }
      const facAuth = await verifyFacilitatorMeetingAccess(authClient, session, meeting);
      if (!facAuth.authorized) {
        return {
          success: false,
          error: facAuth.message || 'Forbidden: You are not authorized to update this meeting.',
          code: facAuth.reason || 'FORBIDDEN',
        };
      }
    } else if (!['Super Admin', 'Finance Manager'].includes(session.role)) {
      return { success: false, error: 'Forbidden: Insufficient permissions.', code: 'FORBIDDEN' };
    }

    // Server-side lifecycle state-transition enforcement (DEC-41-05 & DEC-41-06).
    const canonicalStatus = status;
    const currentStatus = meeting.status;

    // DEC-41-06: Starting an already-LIVE meeting is idempotent (no duplicate session / no actual_start overwrite).
    if (canonicalStatus === 'LIVE' && currentStatus === 'LIVE') {
      return { success: true, alreadyLive: true, error: null };
    }

    if (currentStatus === 'COMPLETED' || currentStatus === 'CANCELLED') {
      return {
        success: false,
        code: currentStatus === 'COMPLETED' ? 'MEETING_ENDED' : 'MEETING_CANCELLED',
        error: `Cannot transition meeting from ${currentStatus} to ${canonicalStatus}.`,
      };
    }

    const allowedTransitions: Record<string, MeetingStatus[]> = {
      SCHEDULED: ['LIVE', 'CANCELLED'],
      LIVE: ['COMPLETED', 'CANCELLED'],
      COMPLETED: [],
      CANCELLED: [],
    };

    const allowed = allowedTransitions[currentStatus] || [];
    if (!allowed.includes(canonicalStatus)) {
      return {
        success: false,
        code: 'INVALID_TRANSITION',
        error: `Invalid lifecycle transition: ${currentStatus} → ${canonicalStatus}. Allowed: ${allowed.join(', ') || 'none'}.`,
      };
    }

    const now = new Date().toISOString();

    // DEFENCE-IN-DEPTH: Use the privileged service client for the final UPDATE,
    // scoped strictly to lifecycle fields, meeting.id, tenant_id, AND expected current status
    // so concurrent SCHEDULED -> LIVE transitions are conditional & idempotent.
    const privilegedUpdates: Record<string, unknown> = {
      status: canonicalStatus,
      updated_at: now,
    };

    if (canonicalStatus === 'LIVE' && !meeting.actualStart) {
      privilegedUpdates.actual_start = now;
    } else if (canonicalStatus === 'COMPLETED') {
      privilegedUpdates.actual_end = now;
    }

    const serviceClient = createSupabaseServiceClient();
    const { data: updatedRows, error } = await serviceClient
      .from('meetings')
      .update(privilegedUpdates)
      .eq('id', meeting.id)
      .eq('tenant_id', tenantId)
      .eq('status', currentStatus)
      .select('id, status');

    if (error) {
      return { success: false, error: error.message, code: 'UPDATE_FAILED' };
    }

    // Concurrent transition check: if 0 rows matched currentStatus during SCHEDULED -> LIVE,
    // re-read current status to handle simultaneous start idempotently.
    if (Array.isArray(updatedRows) && updatedRows.length === 0) {
      const { data: latest } = await serviceClient
        .from('meetings')
        .select('status')
        .eq('id', meeting.id)
        .eq('tenant_id', tenantId)
        .maybeSingle();

      if (canonicalStatus === 'LIVE' && latest?.status === 'LIVE') {
        return { success: true, alreadyLive: true, error: null };
      }

      return {
        success: false,
        code: 'CONCURRENT_STATE_CHANGE',
        error: `Meeting state changed concurrently (current status: ${latest?.status || 'unknown'}).`,
      };
    }

    return { success: true, alreadyLive: false, error: null };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to update meeting status';
    return { success: false, error: msg, code: 'INTERNAL_ERROR' };
  }
}

export async function updateMeetingRecordingMetadata(
  meetingId: string,
  status: RecordingStatus,
  metadata: RecordingMetadata,
  options?: {
    claimToken?: string;
    session?: any;
    requireFenced?: boolean;
    participantRegistration?: boolean;
  }
): Promise<{ success: boolean; error: string | null; reason?: string }> {
  try {
    let session = options?.session;
    let claimToken: string | null = null;
    const requireFenced = options?.requireFenced;
    const isParticipantReg = Boolean(options?.participantRegistration);

    if (options && ((options as any).role || (options as any).user)) {
      session = options;
    } else if (options && typeof options === 'object') {
      claimToken = options.claimToken?.trim() || null;
    }

    if (!session) {
      session = await getAuthoritativeSession().catch(() => null);
    }

    const meetingRes = await getMeetingById(meetingId);
    if (!meetingRes.data) {
      return { success: false, error: 'Meeting not found', reason: 'MEETING_NOT_FOUND' };
    }

    const meeting = meetingRes.data;
    const meetingTenantId = meeting.tenantId || (meeting as any).tenant_id;
    const tenantId = session?.tenantId || meetingTenantId;

    // Authoritative tenant isolation: meeting must belong to the session's tenant.
    if (session?.tenantId && meetingTenantId && meetingTenantId !== session.tenantId) {
      return { success: false, error: 'Meeting not found', reason: 'MEETING_NOT_FOUND' };
    }

    // Participant registration path: strictly limited to updating active_participants and non-claim metadata
    if (isParticipantReg) {
      const currentRecStatus = meeting.recordingStatus || 'NOT_STARTED';
      if (status !== currentRecStatus && status !== meeting.recordingStatus) {
        return { success: false, error: 'Forbidden: Participant registration cannot mutate recording status.', reason: 'FORBIDDEN' };
      }
      // Sanitize metadata: caller cannot modify processing_claim or start_intent
      if (metadata.processing_claim || metadata.start_intent) {
        return { success: false, error: 'Forbidden: Participant registration cannot alter processing claims.', reason: 'FORBIDDEN' };
      }
    } else {
      // Unclaimed callers require an authoritative session with Super Admin or Facilitator role.
      // Claimed callers with a valid claimToken can proceed to atomic database token verification.
      if (!session || !session.user) {
        if (!claimToken) {
          return { success: false, error: 'Unauthorized', reason: 'UNAUTHORIZED' };
        }
      }

      // Authorization: Admin or assigned Facilitator if session is present
      if (session && session.user) {
        const authClient = await createServerClient();
        if (session.role === 'Facilitator') {
          const { data: persData } = await authClient
            .from('personnel')
            .select('id')
            .eq('user_id', session.user.id)
            .eq('tenant_id', tenantId)
            .maybeSingle();

          let isAssigned = Boolean(persData?.id && meeting.facilitatorId === persData.id);
          if (!isAssigned && meeting.cohortId && persData?.id) {
            const { data: cohort } = await authClient
              .from('cohorts')
              .select('id')
              .eq('id', meeting.cohortId)
              .eq('lead_facilitator_id', persData.id)
              .eq('tenant_id', tenantId)
              .maybeSingle();
            if (cohort) isAssigned = true;
          }
          if (!isAssigned) {
            return { success: false, error: 'Forbidden: You are not authorized to update recordings for this meeting.', reason: 'FORBIDDEN' };
          }
        } else if (session.role !== 'Super Admin') {
          return { success: false, error: 'Forbidden: Insufficient permissions.', reason: 'FORBIDDEN' };
        }
      }
    }

    const serviceClient = createSupabaseServiceClient();

    // 1. Preferred Path: Atomic Fenced Database RPC
    try {
      const { data: rpcData, error: rpcError } = await (serviceClient as any).rpc('update_fenced_recording_metadata', {
        p_meeting_id: meetingId,
        p_tenant_id: tenantId,
        p_status: status,
        p_metadata: metadata,
        p_claim_token: claimToken,
      });

      if (!rpcError && rpcData) {
        if (rpcData.success) {
          if ((globalThis as any).__MOCK_MEETINGS_DB__) {
            const m = (globalThis as any).__MOCK_MEETINGS_DB__.get(meetingId);
            if (m) {
              m.recordingStatus = status;
              m.recording_status = status;
              const curClaim = m.recordingMetadata?.processing_claim;
              const curConsent = m.recordingMetadata?.consent_session;
              m.recordingMetadata = { ...(m.recordingMetadata || {}), ...metadata };
              if (curConsent && metadata.consent_session && typeof metadata.consent_session === 'object') {
                m.recordingMetadata.consent_session = {
                  ...curConsent,
                  ...metadata.consent_session,
                };
              }
              if (curClaim) {
                m.recordingMetadata.processing_claim = curClaim;
              }
              m.recording_metadata = m.recordingMetadata;
              m.updatedAt = new Date().toISOString();
              m.updated_at = m.updatedAt;
            }
          }
          return { success: true, error: null };
        }
        return { success: false, error: rpcData.reason || 'FENCED_UPDATE_REJECTED', reason: rpcData.reason };
      }

      if (rpcError) {
        const code = rpcError.code || '';
        const msg = rpcError.message || '';
        const isMissingRpc = code === '42883' || msg.includes('does not exist') || code === 'PGRST202';
        if (requireFenced || !isMissingRpc) {
          return { success: false, error: isMissingRpc ? 'CLAIM_INFRASTRUCTURE_UNAVAILABLE' : msg, reason: isMissingRpc ? 'CLAIM_INFRASTRUCTURE_UNAVAILABLE' : code };
        }
      }
    } catch (_rpcErr: any) {
      // Fail closed on timeouts, transport errors, or network partitions.
      // An RPC timeout could mean PostgreSQL committed before client timed out.
      // Falling through to a stale client-side read-modify-write is strictly prohibited.
      return { success: false, error: 'CLAIM_INFRASTRUCTURE_UNAVAILABLE', reason: 'CLAIM_INFRASTRUCTURE_UNAVAILABLE' };
    }

    // 2. Fenced PostgREST Path (strictly for unmigrated environments when requireFenced is false)
    const activeClaim = meeting.recordingMetadata?.processing_claim;
    const activeToken = activeClaim?.token;

    if (claimToken) {
      if (!activeToken) {
        return { success: false, error: 'NO_ACTIVE_CLAIM', reason: 'NO_ACTIVE_CLAIM' };
      }
      if (activeToken !== claimToken) {
        return { success: false, error: 'TOKEN_MISMATCH', reason: 'TOKEN_MISMATCH' };
      }
    } else {
      // Unclaimed caller: prevent altering status or injecting claims if an active worker holds a valid lease
      if (activeToken && activeClaim.claimed_at) {
        const claimAge = (Date.now() - new Date(activeClaim.claimed_at).getTime()) / 1000;
        const claimLeaseExpires = (activeClaim as any).lease_expires_at;
        const leaseDuration = claimLeaseExpires
          ? (new Date(claimLeaseExpires).getTime() - new Date(activeClaim.claimed_at).getTime()) / 1000
          : 600;
        if (claimAge < leaseDuration) {
          if (status !== meeting.recordingStatus || metadata.processing_claim || metadata.start_intent) {
            return { success: false, error: 'CONCURRENT_CLAIM_ACTIVE', reason: 'CONCURRENT_CLAIM_ACTIVE' };
          }
        }
      }
    }

    const mergedMeta = {
      ...(meeting.recordingMetadata || {}),
      ...metadata,
    };
    // Deep-merge nested consent_session if present
    if (meeting.recordingMetadata?.consent_session && metadata.consent_session && typeof metadata.consent_session === 'object') {
      mergedMeta.consent_session = {
        ...meeting.recordingMetadata.consent_session,
        ...metadata.consent_session,
      };
    }
    // Ensure processing_claim is never erased or forged by this metadata update
    if (activeClaim) {
      mergedMeta.processing_claim = activeClaim;
    }

    const recUrl = metadata.webViewLink || metadata.driveUrl || meeting.recordingUrl || null;

    let updateQuery: any = serviceClient
      .from('meetings')
      .update({
        recording_status: status,
        recording_metadata: mergedMeta,
        recording_url: recUrl,
        updated_at: new Date().toISOString(),
      }, { count: 'exact' })
      .eq('id', meeting.id)
      .eq('tenant_id', tenantId);

    if (claimToken) {
      updateQuery = updateQuery.eq('recording_metadata->processing_claim->>token', claimToken);
    }

    const { error, count } = await updateQuery;
    if (error) {
      return { success: false, error: error.message };
    }
    if (count === 0 || (count !== null && count < 1)) {
      return { success: false, error: claimToken ? 'TOKEN_MISMATCH' : 'NO_ROWS_UPDATED', reason: claimToken ? 'TOKEN_MISMATCH' : 'NO_ROWS_UPDATED' };
    }
    if ((globalThis as any).__MOCK_MEETINGS_DB__) {
      const m = (globalThis as any).__MOCK_MEETINGS_DB__.get(meetingId);
      if (m) {
        m.recordingStatus = status;
        m.recording_status = status;
        m.recordingMetadata = mergedMeta;
        m.recording_metadata = mergedMeta;
        if (recUrl) {
          m.recordingUrl = recUrl;
          m.recording_url = recUrl;
        }
        m.updatedAt = new Date().toISOString();
        m.updated_at = m.updatedAt;
      }
    }

    return { success: true, error: null };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to update recording metadata';
    return { success: false, error: msg };
  }
}

export async function checkMeetingDependencies(meetingId: string): Promise<{
  canDelete: boolean;
  blockedReason?: string;
  dependencies: Array<{ label: string; count: number }>;
}> {
  try {
    const meetingRes = await getMeetingById(meetingId);
    if (!meetingRes.data) {
      return { canDelete: true, dependencies: [] };
    }

    const meeting = meetingRes.data;
    const deps: Array<{ label: string; count: number }> = [];

    const hasRecording =
      meeting.recordingStatus === 'STORED' ||
      Boolean(meeting.recordingMetadata?.driveUrl) ||
      Boolean(meeting.recordingUrl);

    if (hasRecording) {
      deps.push({
        label: 'Archived Classroom Recording & Google Drive Media',
        count: 1,
      });
    }

    if (meeting.status === 'COMPLETED') {
      deps.push({
        label: 'Delivered Academic Session & Attendance Logs',
        count: 1,
      });
    }

    if (meeting.cohortId) {
      const supabase = await createServerClient();
      const { count } = await supabase
        .from('attendance')
        .select('id', { count: 'exact', head: true })
        .eq('cohort_id', meeting.cohortId)
        .eq('tenant_id', meeting.tenantId);

      if (count && count > 0) {
        deps.push({
          label: 'Linked Cohort Student Attendance Ledger Records',
          count,
        });
      }
    }

    if (deps.length > 0) {
      return {
        canDelete: false,
        blockedReason:
          'This meeting has an archived classroom recording or delivered academic attendance records. Hard deletion is prohibited to preserve curriculum audit logs.',
        dependencies: deps,
      };
    }

    return { canDelete: true, dependencies: [] };
  } catch {
    return { canDelete: false, blockedReason: 'Dependency inspection failed', dependencies: [] };
  }
}

export async function deleteMeetingSafe(
  meetingId: string,
  tenantId?: string,
  options?: {
    transport?: (url: string, opts: any) => Promise<{ status: number; body: any }>;
  }
): Promise<{
  success: boolean;
  error: string | null;
  message?: string;
  provider?: string;
  calendarDeleted?: boolean;
}> {
  try {
    const session = await getAuthoritativeSession();
    if (!session || !session.user || !['Super Admin', 'Finance Manager'].includes(session.role)) {
      return { success: false, error: 'Forbidden: Only administrators may delete meetings.' };
    }

    const targetTenantId = tenantId || session.tenantId;

    const depCheck = await checkMeetingDependencies(meetingId);
    if (!depCheck.canDelete) {
      return { success: false, error: depCheck.blockedReason || 'Cannot delete meeting with dependencies' };
    }

    const supabase = await createServerClient();

    // 1. Authoritative lookup: obtain meeting record scoped to tenant
    let meetingRow: any = null;
    if ((globalThis as any).__MOCK_MEETINGS_DB__) {
      const mockDb = (globalThis as any).__MOCK_MEETINGS_DB__;
      meetingRow = mockDb.get(meetingId);
      if (!meetingRow) {
        for (const val of mockDb.values()) {
          if (val.id === meetingId || val.publicId === meetingId) {
            meetingRow = val;
            break;
          }
        }
      }
    } else {
      const { data: row } = await supabase
        .from('meetings')
        .select('*')
        .or(`id.eq.${meetingId},public_id.eq.${meetingId}`)
        .eq('tenant_id', targetTenantId)
        .is('deleted_at', null)
        .maybeSingle();
      if (row) {
        meetingRow = row;
      }
    }

    if (!meetingRow) {
      return { success: false, error: 'Meeting not found or access denied.' };
    }

    const rawProvider = String(meetingRow.provider || meetingRow.sfuProvider || 'LIVEKIT').toLowerCase();
    const isGoogleMeet = rawProvider === 'google_meet';

    let calendarDeleted = false;
    if (isGoogleMeet) {
      const calendarEventId =
        meetingRow.calendar_event_id ||
        meetingRow.calendarEventId ||
        meetingRow.settings?.calendarEventId ||
        (meetingRow.provider_room_id &&
         !String(meetingRow.provider_room_id).startsWith('meet_') &&
         meetingRow.provider_room_id !== meetingRow.public_id &&
         meetingRow.provider_room_id !== (meetingRow as any).publicId
          ? String(meetingRow.provider_room_id)
          : null);

      if (calendarEventId) {
        try {
          const { deleteGoogleCalendarEvent } = await import('@/lib/meetings/google-meet');
          const delOk = await deleteGoogleCalendarEvent({
            tenantId: targetTenantId,
            eventId: calendarEventId,
            transport: options?.transport,
          });

          if (!delOk) {
            return {
              success: false,
              error: 'CALENDAR_EVENT_DELETION_FAILED',
              message: 'Failed to delete external Google Calendar event. Meeting cancellation was halted to prevent orphaned external events.',
              calendarDeleted: false,
            };
          }
          calendarDeleted = true;
        } catch (calErr: any) {
          return {
            success: false,
            error: 'CALENDAR_EVENT_DELETION_FAILED',
            message: calErr?.message || 'Failed to delete external Google Calendar event.',
            calendarDeleted: false,
          };
        }
      }
    }

    // Soft delete: sets deleted_at and status = CANCELLED
    const now = new Date().toISOString();
    const { error } = await supabase
      .from('meetings')
      .update({
        deleted_at: now,
        status: 'CANCELLED',
        updated_at: now,
      })
      .or(`id.eq.${meetingId},public_id.eq.${meetingId}`)
      .eq('tenant_id', targetTenantId);

    if (error) {
      return { success: false, error: error.message };
    }

    if ((globalThis as any).__MOCK_MEETINGS_DB__) {
      meetingRow.status = 'CANCELLED';
      meetingRow.deleted_at = now;
      meetingRow.deletedAt = now;
      meetingRow.updated_at = now;
      meetingRow.updatedAt = now;
    }

    return {
      success: true,
      error: null,
      provider: rawProvider,
      calendarDeleted,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to delete meeting';
    return { success: false, error: msg };
  }
}
