/**
 * app/api/meetings/join/route.ts — Phase 2 Meetings Persistence & Security
 * Route handler for Meeting Join & Token Issuance.
 * Issues short-lived LiveKit token only after strict database-backed authorization.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase/server';
import { getAuthoritativeSession } from '@/lib/auth/server';
import { getSFUService } from '@/lib/meetings/sfu';
import { getMeetingById, updateMeetingStatus, verifyFacilitatorMeetingAccess } from '@/lib/meetings/queries';
import { validateMeetingProviderReadiness } from '@/lib/meetings/provider-readiness';
import { registerMeetingParticipant } from '@/lib/meetings/recording-service';

export async function POST(req: NextRequest) {
  try {
    const session = await getAuthoritativeSession();

    if (!session || !session.user) {
      return NextResponse.json(
        { error: 'UNAUTHORIZED', message: 'You must be logged into Clasptek to join this meeting.' },
        { status: 401 }
      );
    }

    const tenantId = session.tenantId;
    if (!tenantId) {
      return NextResponse.json({ error: 'FORBIDDEN', message: 'Authoritative tenant could not be resolved.' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const { publicId, meetingId } = body;

    const identifier = publicId || meetingId;
    if (!identifier) {
      return NextResponse.json({ error: 'Meeting identifier is required' }, { status: 400 });
    }

    const meetingRes = await getMeetingById(identifier);
    if (!meetingRes.data) {
      return NextResponse.json({ error: 'MEETING_NOT_FOUND', message: 'Meeting not found' }, { status: 404 });
    }

    const meeting = meetingRes.data;

    // Cross-tenant prevention
    if (meeting.tenantId !== tenantId) {
      return NextResponse.json({ error: 'MEETING_NOT_FOUND', message: 'Meeting not found' }, { status: 404 });
    }

    // Soft delete check
    if (meeting.deletedAt) {
      return NextResponse.json({ error: 'MEETING_NOT_FOUND', message: 'Meeting not found' }, { status: 404 });
    }

    // Canonical status check
    if (meeting.status === 'COMPLETED') {
      return NextResponse.json(
        { error: 'MEETING_ENDED', message: 'This meeting has completed. Thank you for attending.' },
        { status: 400 }
      );
    }

    if (meeting.status === 'CANCELLED') {
      return NextResponse.json(
        { error: 'MEETING_CANCELLED', message: 'This meeting has been cancelled.' },
        { status: 400 }
      );
    }

    const supabase = await createServerClient();
    const userRole = session.role;
    let isHost = false;
    let participantRole: 'HOST' | 'FACILITATOR' | 'STUDENT' = 'STUDENT';

    if (['Super Admin', 'Finance Manager'].includes(userRole)) {
      isHost = true;
      participantRole = 'HOST';
    } else if (userRole === 'Facilitator') {
      // Phase 2B.6.43 (DEC-41-02 & DEC-41-04): Unified active-personnel & 3-source assignment check
      const facAuth = await verifyFacilitatorMeetingAccess(supabase, session, meeting);
      if (!facAuth.authorized) {
        return NextResponse.json(
          {
            error: facAuth.reason || 'UNAUTHORIZED_MEETING_ACCESS',
            message:
              facAuth.message ||
              'You are not assigned as an active facilitator to this meeting, its cohort, or its training session.',
          },
          { status: 403 }
        );
      }

      isHost = true;
      participantRole = 'HOST';
    } else if (userRole === 'Student') {
      // Authoritative student lookup: auth.uid() -> students.user_id -> students.id
      const { data: studData } = await supabase
        .from('students')
        .select('id')
        .eq('user_id', session.user.id)
        .eq('tenant_id', tenantId)
        .maybeSingle();

      const studentId = studData?.id;
      if (!studentId) {
        return NextResponse.json(
          {
            error: 'UNAUTHORIZED_MEETING_ACCESS',
            message: 'No student profile found for your user account.',
          },
          { status: 403 }
        );
      }

      const accessScope = meeting.participantAccess || 'COHORT_ONLY';

      if (accessScope === 'COHORT_ONLY') {
        if (!meeting.cohortId) {
          return NextResponse.json(
            {
              error: 'UNAUTHORIZED_MEETING_ACCESS',
              message: 'This meeting is restricted to a cohort, but no cohort is assigned.',
            },
            { status: 403 }
          );
        }

        // Check active enrolment in meeting's cohort
        const { data: enrolment } = await supabase
          .from('enrolments')
          .select('id')
          .eq('cohort_id', meeting.cohortId)
          .eq('student_id', studentId)
          .eq('tenant_id', tenantId)
          .not('status', 'in', '("CANCELLED","WITHDRAWN")')
          .maybeSingle();

        if (!enrolment) {
          return NextResponse.json(
            {
              error: 'UNAUTHORIZED_MEETING_ACCESS',
              message: 'You are not enrolled in the cohort scheduled for this meeting.',
            },
            { status: 403 }
          );
        }
      } else if (accessScope === 'ALL_STUDENTS') {
        // Enforce tenant membership and student role; already confirmed via studData and tenantId
      }

      isHost = false;
      participantRole = 'STUDENT';
    } else {
      return NextResponse.json(
        {
          error: 'UNAUTHORIZED_MEETING_ACCESS',
          message: 'Staff access to live classroom meetings requires administrative or facilitator authorization.',
        },
        { status: 403 }
      );
    }

    // Phase 2B.6.45 & 2B.6.47 (AUTH-1M / AUTH-1O): Validate provider selection & Google Meet URL
    // via shared provider-readiness helper BEFORE transitioning a SCHEDULED meeting to LIVE.
    // LiveKit config & token signing continue through the existing LiveKit block below (verifyLiveKitConfig: false).
    const readiness = await validateMeetingProviderReadiness(meeting, { verifyLiveKitConfig: false });
    if (!readiness.ready) {
      return NextResponse.json(
        {
          error: readiness.error,
          message: readiness.message,
        },
        { status: readiness.status }
      );
    }

    // Google Meet Provider handling: URL already validated BEFORE transitioning SCHEDULED -> LIVE
    if (readiness.provider === 'google_meet') {
      // Transition SCHEDULED -> LIVE only after Google Meet URL validation succeeds
      if (isHost && meeting.status === 'SCHEDULED') {
        const startRes = await updateMeetingStatus(meeting.id, 'LIVE');
        if (!startRes.success) {
          return NextResponse.json(
            {
              error: startRes.code || 'MEETING_START_FAILED',
              message: startRes.error || 'Unable to start meeting.',
            },
            { status: 409 }
          );
        }
      }

      return NextResponse.json({
        success: true,
        provider: 'google_meet',
        sfuProvider: 'google_meet',
        redirectUrl: readiness.redirectUrl,
      });
    }

    // LiveKit Provider handling (Phase 2B.6.53 — AUTH-1U / DEC-50-01 / F-46-02):
    // 1. Read-only consent evaluation (zero DB writes) BEFORE LiveKit token signing.
    // 2. LiveKit initialization & stateless JWT signing.
    // 3. Meeting activation (SCHEDULED -> LIVE) when isHost && SCHEDULED.
    // 4. Authoritative participant registration AFTER token signing & activation succeed.
    //    On failure: return 503 PARTICIPANT_REGISTRATION_FAILED with no token and no LIVE rollback.
    const authName =
      (session.user.user_metadata?.full_name as string) ||
      (session.user.user_metadata?.name as string) ||
      session.user.email;
    const pName = authName || 'Participant';

    const consentSession = meeting.recordingMetadata?.consent_session;
    const isRecordingActive = meeting.recordingStatus === 'RECORDING';
    const isConsentActive = Boolean(
      consentSession && ['PENDING_CONSENT', 'ALL_GRANTED', 'ACTIVE_RECORDING'].includes(consentSession.status)
    );
    let canPublish = !(isRecordingActive || isConsentActive);
    let requiresConsent = isRecordingActive || isConsentActive;

    let sfu;
    let tokenResult;
    try {
      sfu = getSFUService();
      tokenResult = await sfu.generateParticipantToken({
        roomId: meeting.publicId,
        participantId: session.user.id,
        participantName: pName,
        isHost,
        role: participantRole,
        canPublish,
      });
    } catch (providerErr: unknown) {
      const statusCode =
        typeof (providerErr as { statusCode?: unknown })?.statusCode === 'number'
          ? (providerErr as { statusCode: number }).statusCode
          : 503;
      const errCode =
        typeof (providerErr as { code?: unknown })?.code === 'string'
          ? (providerErr as { code: string }).code
          : 'PROVIDER_INIT_FAILED';
      const errMsg =
        providerErr instanceof Error ? providerErr.message : 'Unable to initialize meeting provider.';
      return NextResponse.json(
        {
          error: errCode,
          message: errMsg,
        },
        { status: statusCode }
      );
    }

    // Transition SCHEDULED -> LIVE only after LiveKit provider initialization & token generation succeed
    if (isHost && meeting.status === 'SCHEDULED') {
      const startRes = await updateMeetingStatus(meeting.id, 'LIVE');
      if (!startRes.success) {
        return NextResponse.json(
          {
            error: startRes.code || 'MEETING_START_FAILED',
            message: startRes.error || 'Unable to start meeting.',
          },
          { status: 409 }
        );
      }
    }

    // Authoritative participant registration AFTER provider init/token & activation succeed (DEC-50-01 Option A).
    try {
      const regRes = await registerMeetingParticipant({
        meetingId: meeting.id,
        participantId: session.user.id,
        participantName: pName,
        role: participantRole,
        session,
      });
      if (!regRes || typeof regRes.canPublish !== 'boolean' || typeof regRes.requiresConsent !== 'boolean') {
        return NextResponse.json(
          {
            error: 'PARTICIPANT_REGISTRATION_FAILED',
            message: 'Unable to register participant for this session. Please retry joining.',
          },
          { status: 503 }
        );
      }
      if (regRes.canPublish !== canPublish) {
        tokenResult = await sfu.generateParticipantToken({
          roomId: meeting.publicId,
          participantId: session.user.id,
          participantName: pName,
          isHost,
          role: participantRole,
          canPublish: regRes.canPublish,
        });
      }
      canPublish = regRes.canPublish;
      requiresConsent = regRes.requiresConsent;
    } catch (regErr: unknown) {
      const regStatus =
        typeof (regErr as { statusCode?: unknown })?.statusCode === 'number' &&
        (regErr as { statusCode: number }).statusCode === 403
          ? 403
          : 503;
      const regCode = regStatus === 403 ? 'UNAUTHORIZED_MEETING_ACCESS' : 'PARTICIPANT_REGISTRATION_FAILED';
      const regMessage =
        regStatus === 403
          ? 'You are not authorized to register for this meeting.'
          : 'Unable to register participant for this session. Please retry joining.';
      return NextResponse.json(
        {
          error: regCode,
          message: regMessage,
        },
        { status: regStatus }
      );
    }

    return NextResponse.json({
      success: true,
      participantSessionId: `mp_${Date.now()}`,
      participantId: session.user.id,
      participantName: pName,
      role: participantRole,
      isHost,
      canPublish,
      requiresConsent,
      sfuProvider: 'livekit',
      token: tokenResult.token,
      serverUrl: tokenResult.serverUrl,
      meeting:
        isHost && meeting.status === 'SCHEDULED'
          ? { ...meeting, status: 'LIVE' }
          : meeting,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
