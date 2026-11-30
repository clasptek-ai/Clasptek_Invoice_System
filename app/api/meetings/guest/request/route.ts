/**
 * app/api/meetings/guest/request/route.ts — Clasptek Meetings Guest Entry
 * Public endpoint for external guests to request entry into a LiveKit meeting.
 * Puts guest into PENDING status in the waiting room ledger.
 *
 * Security Invariants (Finding V-03 + R-18/R-19 + DEC-63-01):
 * - Rate-limited per client IP (10 requests/min).
 * - Does not require a staff/student session (resolves meeting via parameterized service-client lookup).
 * - Strict syntax validation against PostgREST filter injection before any DB lookup.
 * - Rejects cancelled, completed, deleted, or Google Meet meetings (DEC-63-01: Google Meet manages its own lobby).
 * - Fails closed with 500 PERSISTENCE_ERROR if durable PostgreSQL insert is not confirmed.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServiceClient } from '@/lib/supabase/server';
import { createGuestRequest } from '@/lib/meetings/guest-requests';
import { checkRateLimit, getClientIp } from '@/lib/utils/rate-limit';
import { apiErrorResponse } from '@/lib/utils/api-error';

const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PUBLIC_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;

export async function POST(req: NextRequest) {
  const ip = getClientIp(req);
  const rate = checkRateLimit(`guest_request:${ip}`, 10, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      {
        error: 'RATE_LIMITED',
        message: 'Too many meeting join requests. Please wait before trying again.',
      },
      {
        status: 429,
        headers: { 'Retry-After': String(rate.retryAfterSeconds) },
      }
    );
  }

  try {
    const body = await req.json().catch(() => ({}));
    const { publicId, meetingId, guestName, guestEmail, guestOrganization } = body;

    const identifier = publicId || meetingId;
    if (!identifier) {
      return NextResponse.json({ error: 'Meeting identifier is required' }, { status: 400 });
    }

    const cleanId = String(identifier).trim();
    const isUuid = UUID_REGEX.test(cleanId);
    const isPublicFormat = PUBLIC_ID_REGEX.test(cleanId);

    // Finding V-03: Strict syntax validation prevents PostgREST filter injection
    if (!isPublicFormat && !isUuid) {
      return NextResponse.json(
        { error: 'MEETING_NOT_FOUND', message: 'Invalid meeting identifier' },
        { status: 404 }
      );
    }

    if (!guestName || !String(guestName).trim()) {
      return NextResponse.json({ error: 'Your name is required to request entry.' }, { status: 400 });
    }

    if (!guestEmail || !String(guestEmail).trim() || !String(guestEmail).includes('@')) {
      return NextResponse.json({ error: 'A valid email address is required.' }, { status: 400 });
    }

    // Finding V-03 & F-75-01: Resolve authoritative meeting safely without trusting client access mode or tenant
    const supabase = createSupabaseServiceClient();
    let meeting: {
      id: string;
      public_id: string;
      tenant_id: string;
      title?: string | null;
      status?: string | null;
      provider?: string | null;
      sfu_provider?: string | null;
      participant_access?: string | null;
      deleted_at?: string | null;
    } | null = null;

    // Parameterized lookup by public_id (never interpolated into .or())
    const { data: byPublic, error: publicErr } = await supabase
      .from('meetings')
      .select('id, public_id, tenant_id, title, status, provider, participant_access, deleted_at')
      .eq('public_id', cleanId)
      .is('deleted_at', null)
      .maybeSingle();

    if (publicErr) {
      return apiErrorResponse(publicErr, 500, 'Unable to verify meeting record.');
    }

    if (byPublic) {
      meeting = byPublic;
    } else if (isUuid) {
      const { data: byId, error: idErr } = await supabase
        .from('meetings')
        .select('id, public_id, tenant_id, title, status, provider, participant_access, deleted_at')
        .eq('id', cleanId)
        .is('deleted_at', null)
        .maybeSingle();

      if (idErr) {
        return apiErrorResponse(idErr, 500, 'Unable to verify meeting record.');
      }
      meeting = byId;
    }

    if (!meeting || meeting.deleted_at || !meeting.tenant_id || !meeting.id || !meeting.public_id) {
      return NextResponse.json({ error: 'MEETING_NOT_FOUND', message: 'Meeting not found' }, { status: 404 });
    }

    // F-75-01: Strictly enforce exact authoritative participant_access === 'PUBLIC_TOKEN' (fail-closed).
    // Never substitute a default, never infer public access from meeting ID/URL, and never trust client input.
    if (meeting.participant_access !== 'PUBLIC_TOKEN') {
      return NextResponse.json(
        {
          error: 'GUEST_ACCESS_DISABLED',
          message: 'This meeting does not accept public guest requests. Please sign in with your Clasptek account.',
        },
        { status: 403 }
      );
    }

    // F-75-01: Explicit lifecycle allowlist — only SCHEDULED and LIVE meetings may accept new guest requests.
    const meetingStatus = typeof meeting.status === 'string' ? meeting.status : '';
    if (meetingStatus === 'COMPLETED' || meetingStatus === 'ENDED') {
      return NextResponse.json(
        { error: 'MEETING_ENDED', message: 'This meeting has completed. New guests cannot join.' },
        { status: 400 }
      );
    }

    if (meetingStatus === 'CANCELLED') {
      return NextResponse.json(
        { error: 'MEETING_CANCELLED', message: 'This meeting has been cancelled.' },
        { status: 400 }
      );
    }

    if (meetingStatus !== 'SCHEDULED' && meetingStatus !== 'LIVE') {
      return NextResponse.json(
        { error: 'MEETING_NOT_JOINABLE', message: 'This meeting is not open for guest entry.' },
        { status: 400 }
      );
    }

    // DEC-63-01: Google Meet meetings manage their own lobby and never use LiveKit guest waiting-room tokens.
    const normalizedProvider = String(meeting.provider || meeting.sfu_provider || 'livekit').trim().toLowerCase();
    if (normalizedProvider === 'google_meet') {
      return NextResponse.json(
        {
          error: 'PROVIDER_UNSUPPORTED',
          message: 'Google Meet meetings manage guest admission directly in Google Meet and do not use Clasptek waiting-room tokens.',
        },
        { status: 400 }
      );
    }

    const result = await createGuestRequest({
      tenantId: meeting.tenant_id,
      meetingId: meeting.id,
      meetingPublicId: meeting.public_id,
      guestName: String(guestName).trim(),
      guestEmail: String(guestEmail).trim(),
      guestOrganization: guestOrganization ? String(guestOrganization).trim() : null,
    });

    if (!result.success || !result.requestId || !result.requestToken) {
      return NextResponse.json(
        {
          success: false,
          error: 'PERSISTENCE_ERROR',
          message: 'Unable to submit guest join request right now. Please try again.',
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      requestId: result.requestId,
      requestToken: result.requestToken,
      status: 'PENDING',
      message: 'Your request has been submitted. Please wait for the host to admit you.',
    });
  } catch (err: unknown) {
    return apiErrorResponse(err, 500, 'Unable to submit guest join request.');
  }
}
