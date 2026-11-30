/**
 * app/api/meetings/action/route.ts — Phase 2 Meetings Persistence & Security
 * Route handler for Meeting Operations & Host Controls:
 * - GET: Status of room
 * - POST: START, END_MEETING (COMPLETED), DELETE_MEETING (soft-delete), CHECK_DEPENDENCIES, etc.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase/server';
import { getAuthoritativeSession } from '@/lib/auth/server';
import {
  updateMeetingStatus,
  getMeetingById,
  checkMeetingDependencies,
  deleteMeetingSafe,
  verifyFacilitatorMeetingAccess,
} from '@/lib/meetings/queries';
import { validateMeetingProviderReadiness } from '@/lib/meetings/provider-readiness';

export async function GET(req: NextRequest) {
  try {
    const session = await getAuthoritativeSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized: Authentication required.' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const publicId = searchParams.get('publicId') || searchParams.get('meetingId');

    if (!publicId) {
      return NextResponse.json({ error: 'Meeting publicId is required' }, { status: 400 });
    }

    const meetingRes = await getMeetingById(publicId);
    const meeting = meetingRes.data;

    // Strict tenant isolation (do not leak existence across tenants)
    if (!meeting || meeting.tenantId !== session.tenantId) {
      return NextResponse.json({ error: 'Meeting not found' }, { status: 404 });
    }

    // Role & meeting ownership / participation authorization (Phase 2B.6.43 — DEC-41-02 & DEC-41-04)
    if (session.role === 'Facilitator') {
      const supabase = await createServerClient();
      const facAuth = await verifyFacilitatorMeetingAccess(supabase, session, meeting);
      if (!facAuth.authorized) {
        return NextResponse.json(
          { error: facAuth.message || 'Forbidden: Not assigned to this meeting.' },
          { status: 403 }
        );
      }
    } else if (session.role === 'Student') {
      if (meeting.participantAccess !== 'ALL_STUDENTS') {
        return NextResponse.json({ error: 'Forbidden: Insufficient permissions to inspect this meeting.' }, { status: 403 });
      }
    } else if (!['Super Admin', 'Finance Manager', 'Staff'].includes(session.role)) {
      return NextResponse.json({ error: 'Forbidden: Insufficient permissions.' }, { status: 403 });
    }

    // Minimal sanitized response fields (never expose recordingMetadata, settings, or internal credentials)
    return NextResponse.json({
      success: true,
      roomId: meeting.publicId,
      sfuStatus: meeting.status,
      meeting: {
        id: meeting.id,
        publicId: meeting.publicId,
        title: meeting.title,
        status: meeting.status,
        scheduledStart: meeting.scheduledStart,
        scheduledEnd: meeting.scheduledEnd,
        sfuProvider: meeting.sfuProvider,
        recordingStatus: meeting.recordingStatus,
      },
      participants: [],
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getAuthoritativeSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const actionQuery = searchParams.get('action');

    const body = await req.json().catch(() => ({}));
    const action = (actionQuery || body.action || '').toUpperCase();
    const meetingId = body.meetingId || body.publicId;

    if (action === 'CHECK_DEPENDENCIES') {
      if (!meetingId) return NextResponse.json({ error: 'meetingId required' }, { status: 400 });
      const depCheck = await checkMeetingDependencies(meetingId);
      return NextResponse.json({ success: true, ...depCheck });
    }

    if (action === 'DELETE_MEETING' || action === 'CANCEL_MEETING' || action === 'CANCEL') {
      if (!['Super Admin', 'Finance Manager'].includes(session.role)) {
        return NextResponse.json({ error: 'Forbidden: Insufficient permissions to delete meetings.' }, { status: 403 });
      }
      if (!meetingId) return NextResponse.json({ error: 'meetingId required' }, { status: 400 });
      const delRes = await deleteMeetingSafe(meetingId, session.tenantId);
      if (!delRes.success) {
        const statusCode = delRes.error === 'CALENDAR_EVENT_DELETION_FAILED' ? 502 : 400;
        return NextResponse.json({ error: delRes.error, message: delRes.message || delRes.error }, { status: statusCode });
      }
      return NextResponse.json({
        success: true,
        action: 'DELETE_MEETING',
        calendarDeleted: delRes.calendarDeleted,
      });
    }

    if (action === 'START_MEETING' || action === 'START') {
      if (!meetingId) return NextResponse.json({ error: 'meetingId required' }, { status: 400 });
      const mtgRes = await getMeetingById(meetingId);
      if (!mtgRes.data || mtgRes.data.tenantId !== session.tenantId) {
        return NextResponse.json({ error: 'Meeting not found' }, { status: 404 });
      }
      if (session.role === 'Facilitator') {
        const supabase = await createServerClient();
        const facAuth = await verifyFacilitatorMeetingAccess(supabase, session, mtgRes.data);
        if (!facAuth.authorized) {
          return NextResponse.json(
            { error: facAuth.message || 'Forbidden: You are not authorized to start this meeting.' },
            { status: 403 }
          );
        }
      } else if (!['Super Admin', 'Finance Manager'].includes(session.role)) {
        return NextResponse.json({ error: 'Forbidden: Insufficient permissions to start this meeting.' }, { status: 403 });
      }

      // DEC-41-06: Reject terminal statuses before provider readiness or status transition.
      if (mtgRes.data.status === 'COMPLETED') {
        return NextResponse.json(
          { error: 'Cannot transition meeting from COMPLETED to LIVE.', code: 'MEETING_ENDED' },
          { status: 409 }
        );
      }
      if (mtgRes.data.status === 'CANCELLED') {
        return NextResponse.json(
          { error: 'Cannot transition meeting from CANCELLED to LIVE.', code: 'MEETING_CANCELLED' },
          { status: 409 }
        );
      }

      // Phase 2B.6.47 (AUTH-1O / F-46-01): Validate provider readiness BEFORE transitioning SCHEDULED -> LIVE.
      const readiness = await validateMeetingProviderReadiness(mtgRes.data, { verifyLiveKitConfig: true });
      if (!readiness.ready) {
        return NextResponse.json(
          {
            error: readiness.error,
            code: readiness.error,
            message: readiness.message,
          },
          { status: readiness.status }
        );
      }

      const startRes = await updateMeetingStatus(mtgRes.data.id, 'LIVE');
      if (!startRes.success) {
        const status = startRes.code === 'FORBIDDEN' || startRes.code === 'INACTIVE_PERSONNEL' ? 403 : 409;
        return NextResponse.json({ error: startRes.error || 'Unable to start meeting.', code: startRes.code }, { status });
      }
      return NextResponse.json({
        success: true,
        action: 'START_MEETING',
        alreadyLive: Boolean(startRes.alreadyLive),
        startedAt: new Date().toISOString(),
      });
    }

    if (action === 'END_MEETING' || action === 'END') {
      if (!meetingId) return NextResponse.json({ error: 'meetingId required' }, { status: 400 });
      const mtgRes = await getMeetingById(meetingId);
      if (!mtgRes.data || mtgRes.data.tenantId !== session.tenantId) {
        return NextResponse.json({ error: 'Meeting not found' }, { status: 404 });
      }
      if (session.role === 'Facilitator') {
        const supabase = await createServerClient();
        const facAuth = await verifyFacilitatorMeetingAccess(supabase, session, mtgRes.data);
        if (!facAuth.authorized) {
          return NextResponse.json(
            { error: facAuth.message || 'Forbidden: You are not authorized to end this meeting.' },
            { status: 403 }
          );
        }
      } else if (!['Super Admin', 'Finance Manager'].includes(session.role)) {
        return NextResponse.json({ error: 'Forbidden: Insufficient permissions to end this meeting.' }, { status: 403 });
      }
      const endRes = await updateMeetingStatus(mtgRes.data.id, 'COMPLETED');
      if (!endRes.success) {
        return NextResponse.json({ error: endRes.error || 'Unable to end meeting.', code: endRes.code }, { status: 409 });
      }
      return NextResponse.json({ success: true, action: 'END_MEETING', endedAt: new Date().toISOString() });
    }

    if (action === 'LEAVE') {
      return NextResponse.json({ success: true, action: 'LEAVE', leftAt: new Date().toISOString() });
    }

    if (action === 'MUTE_PARTICIPANT') {
      return NextResponse.json({
        success: true,
        action: 'MUTE_PARTICIPANT',
        participantId: body.targetParticipantId,
      });
    }

    if (action === 'REMOVE_PARTICIPANT') {
      return NextResponse.json({
        success: true,
        action: 'REMOVE_PARTICIPANT',
        participantId: body.targetParticipantId,
      });
    }

    if (action === 'CHAT') {
      const message = {
        id: `msg_${Date.now()}`,
        meetingId,
        senderId: session.user.id,
        senderName: body.senderName || session.user.email || 'Participant',
        content: body.content || '',
        timestamp: new Date().toISOString(),
      };
      return NextResponse.json({ success: true, message });
    }

    if (action === 'START_RECORDING') {
      if (!meetingId) return NextResponse.json({ error: 'meetingId required' }, { status: 400 });
      const { startMeetingRecording, RecordingServiceError } = await import('@/lib/meetings/recording-service');
      try {
        const res = await startMeetingRecording({ meetingId, session });
        return NextResponse.json({ action: 'START_RECORDING', ...res });
      } catch (err: unknown) {
        if (err instanceof RecordingServiceError) {
          return NextResponse.json({ error: err.code, message: err.message }, { status: err.statusCode });
        }
        throw err;
      }
    }

    if (action === 'STOP_RECORDING') {
      if (!meetingId) return NextResponse.json({ error: 'meetingId required' }, { status: 400 });
      const { stopMeetingRecording, RecordingServiceError } = await import('@/lib/meetings/recording-service');
      try {
        const res = await stopMeetingRecording({ meetingId, session });
        return NextResponse.json({ action: 'STOP_RECORDING', ...res });
      } catch (err: unknown) {
        if (err instanceof RecordingServiceError) {
          return NextResponse.json({ error: err.code, message: err.message }, { status: err.statusCode });
        }
        throw err;
      }
    }

    if (action === 'RECORDING_STATUS') {
      if (!meetingId) return NextResponse.json({ error: 'meetingId required' }, { status: 400 });
      const { getMeetingRecordingStatus, RecordingServiceError } = await import('@/lib/meetings/recording-service');
      try {
        const res = await getMeetingRecordingStatus({ meetingId, session });
        return NextResponse.json({ success: true, action: 'RECORDING_STATUS', ...res });
      } catch (err: unknown) {
        if (err instanceof RecordingServiceError) {
          return NextResponse.json({ error: err.code, message: err.message }, { status: err.statusCode });
        }
        throw err;
      }
    }

    if (action === 'RECONCILE_RECORDING') {
      if (!meetingId) return NextResponse.json({ error: 'meetingId required' }, { status: 400 });
      const { reconcileMeetingRecording, RecordingServiceError } = await import('@/lib/meetings/recording-service');
      try {
        const res = await reconcileMeetingRecording({ meetingId, session });
        return NextResponse.json({ action: 'RECONCILE_RECORDING', ...res });
      } catch (err: unknown) {
        if (err instanceof RecordingServiceError) {
          return NextResponse.json({ error: err.code, message: err.message }, { status: err.statusCode });
        }
        throw err;
      }
    }

    return NextResponse.json({ success: true, action });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
