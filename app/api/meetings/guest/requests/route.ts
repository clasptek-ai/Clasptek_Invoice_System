/**
 * app/api/meetings/guest/requests/route.ts — Clasptek Meetings LiveKit Only
 * Host endpoint to list guest requests for a meeting.
 *
 * Security invariants (Phase 2B.4A.7 — R-14A / R-14B / R-14C):
 * - Least-privilege host policy: Super Admin or assigned Facilitator ONLY
 *   (Finance Manager, Finance Staff, Finance Viewer, Staff, Student are DENIED).
 * - Uses shared authorizeMeetingGuestHost() so listing and decision enforce
 *   identical meeting & cohort lead_facilitator_id authorization.
 * - Fails closed when PostgreSQL read errors occur; strips token fields.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/server';
import { getMeetingById } from '@/lib/meetings/queries';
import {
  authorizeMeetingGuestHost,
  listGuestRequestsForMeeting,
} from '@/lib/meetings/guest-requests';

export async function GET(req: NextRequest) {
  try {
    const auth = await requireAuth(req, {
      allowedRoles: ['Super Admin', 'Facilitator'],
    });
    if (auth.errorResponse) return auth.errorResponse;
    const { session } = auth;

    const { searchParams } = new URL(req.url);
    const identifier = searchParams.get('publicId') || searchParams.get('meetingId');

    if (!identifier) {
      return NextResponse.json({ error: 'Meeting identifier is required' }, { status: 400 });
    }

    const meetingRes = await getMeetingById(identifier);
    if (meetingRes.error && meetingRes.error !== 'Meeting not found') {
      return NextResponse.json(
        { error: 'SERVICE_UNAVAILABLE', message: 'Unable to verify meeting record.' },
        { status: 500 }
      );
    }

    if (!meetingRes.data) {
      return NextResponse.json({ error: 'MEETING_NOT_FOUND', message: 'Meeting not found' }, { status: 404 });
    }

    const meeting = meetingRes.data;

    // Cross-tenant verification
    if (meeting.tenantId !== session.tenantId) {
      return NextResponse.json({ error: 'MEETING_NOT_FOUND', message: 'Meeting not found' }, { status: 404 });
    }

    // R-14A / R-14C: Shared least-privilege & cohort-consistent host authorization
    const hostAuth = await authorizeMeetingGuestHost({
      userId: session.user.id,
      role: session.role,
      tenantId: session.tenantId,
      meeting,
    });

    if (!hostAuth.authorized) {
      const status = hostAuth.status === 'PERSISTENCE_ERROR' ? 500 : 403;
      return NextResponse.json(
        {
          error: hostAuth.status === 'PERSISTENCE_ERROR' ? 'AUTHORIZATION_CHECK_FAILED' : 'FORBIDDEN',
          message: hostAuth.error || 'You are not authorized to view guest requests for this meeting.',
        },
        { status }
      );
    }

    const listRes = await listGuestRequestsForMeeting(meeting.publicId, session.tenantId);
    if (!listRes.ok) {
      return NextResponse.json(
        { error: 'PERSISTENCE_ERROR', message: listRes.error },
        { status: 500 }
      );
    }

    // Sanitize output (never expose internal requestToken or LiveKit credentials)
    const sanitized = listRes.requests.map((r) => ({
      id: r.id,
      meetingPublicId: r.meetingPublicId,
      guestName: r.guestName,
      guestEmail: r.guestEmail,
      guestOrganization: r.guestOrganization,
      status: r.status,
      requestedAt: r.requestedAt,
      decidedAt: r.decidedAt,
      expiresAt: r.expiresAt,
    }));

    return NextResponse.json({
      success: true,
      requests: sanitized,
    });
  } catch {
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Unable to load meeting guest requests.' },
      { status: 500 }
    );
  }
}
