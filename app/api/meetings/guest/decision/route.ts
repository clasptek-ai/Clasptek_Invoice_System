/**
 * app/api/meetings/guest/decision/route.ts — Clasptek Meetings LiveKit Only
 * Host endpoint to admit (APPROVE), decline (REJECT), or remove (REVOKE) an external guest.
 *
 * Security invariants (Phase 2B.4A.7 — R-14A / R-14B / R-14C):
 * - Enforces authoritative server-side session & tenant isolation.
 * - Least-privilege host policy: Super Admin or assigned Facilitator ONLY
 *   (Finance Manager, Finance Staff, Finance Viewer, Staff, Student are DENIED).
 * - Shares exact cohort/facilitator assignment check with GET /api/meetings/guest/requests.
 * - Propagates persistence/token failures cleanly with non-success HTTP status codes
 *   without disclosing database internals or secret tokens.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAuthoritativeSession } from '@/lib/auth/server';
import { getMeetingById } from '@/lib/meetings/queries';
import {
  authorizeMeetingGuestHost,
  decideGuestRequest,
} from '@/lib/meetings/guest-requests';

export async function POST(req: NextRequest) {
  try {
    const session = await getAuthoritativeSession();
    if (!session || !session.user) {
      return NextResponse.json({ error: 'UNAUTHORIZED', message: 'Authentication required' }, { status: 401 });
    }

    const tenantId = session.tenantId;
    if (!tenantId) {
      return NextResponse.json(
        { error: 'FORBIDDEN', message: 'Authoritative tenant could not be resolved.' },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const { requestId, decision, publicId, meetingId } = body;

    if (!requestId) {
      return NextResponse.json({ error: 'requestId is required' }, { status: 400 });
    }

    if (!['APPROVE', 'REJECT', 'REVOKE'].includes(decision)) {
      return NextResponse.json(
        { error: 'Invalid decision. Allowed: APPROVE, REJECT, REVOKE' },
        { status: 400 }
      );
    }

    const identifier = publicId || meetingId;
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
    if (meeting.tenantId !== tenantId) {
      return NextResponse.json({ error: 'MEETING_NOT_FOUND', message: 'Meeting not found' }, { status: 404 });
    }

    // R-14A / R-14C: Shared least-privilege & cohort-consistent host authorization
    const hostAuth = await authorizeMeetingGuestHost({
      userId: session.user.id,
      role: session.role,
      tenantId,
      meeting,
    });

    if (!hostAuth.authorized) {
      const status = hostAuth.status === 'PERSISTENCE_ERROR' ? 500 : 403;
      return NextResponse.json(
        {
          error: hostAuth.status === 'PERSISTENCE_ERROR' ? 'AUTHORIZATION_CHECK_FAILED' : 'FORBIDDEN',
          message: hostAuth.error || 'You are not authorized to manage guests for this meeting.',
        },
        { status }
      );
    }

    const result = await decideGuestRequest({
      requestId,
      decision,
      deciderUserId: session.user.id,
      deciderRole: session.role,
      tenantId,
      meetingPublicId: meeting.publicId,
    });

    if (!result.success) {
      const httpStatus =
        result.status === 'FORBIDDEN' || result.status === 'GUEST_ACCESS_DISABLED'
          ? 403
          : result.status === 'NOT_FOUND'
            ? 404
            : result.status === 'INVALID_TRANSITION' || result.status === 'CONFLICT'
              ? 409
              : result.status === 'PERSISTENCE_ERROR' || result.status === 'TOKEN_ERROR'
                ? 500
                : 400;

      return NextResponse.json(
        {
          error: result.status,
          message: result.error || 'Failed to update guest status.',
        },
        { status: httpStatus }
      );
    }

    const message =
      result.status === 'REVOKED'
        ? 'Guest access has been revoked in Clasptek and future token delivery is blocked. If the guest already joined LiveKit, active room disconnect is not performed automatically.'
        : `Guest request has been ${result.status.toLowerCase()}.`;

    return NextResponse.json({
      success: true,
      requestId,
      status: result.status,
      ...(result.revocationScope ? { revocationScope: result.revocationScope } : {}),
      message,
    });
  } catch {
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Unable to process guest admission decision.' },
      { status: 500 }
    );
  }
}
