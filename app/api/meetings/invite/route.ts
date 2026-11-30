/**
 * app/api/meetings/invite/route.ts — Clasptek Meetings LiveKit Only
 * Route handler for Meeting Invitation Dispatch.
 * Dispatches email invitations through the configured email service with delivery feedback.
 * Strictly preserves tenant isolation and returns fallback instructions if no server mailer is configured.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/server';
import { getAuthoritativePersonnel } from '@/lib/ess/queries';
import { getMeetingById } from '@/lib/meetings/queries';
import { isValidGoogleMeetUrl } from '@/lib/meetings/google-meet-url';

export async function POST(req: NextRequest) {
  try {
    const auth = await requireAuth(req, {
      allowedRoles: ['Super Admin', 'Finance Manager', 'Staff', 'Facilitator'],
    });
    if (auth.errorResponse) return auth.errorResponse;
    const { session } = auth;

    const tenantId = session.tenantId;
    if (!tenantId) {
      return NextResponse.json({ error: 'FORBIDDEN', message: 'Authoritative tenant could not be resolved.' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const { meetingId, publicId, recipients, message } = body;

    const identifier = publicId || meetingId;
    if (!identifier) {
      return NextResponse.json({ error: 'Meeting identifier is required' }, { status: 400 });
    }

    const meetingRes = await getMeetingById(identifier);
    if (!meetingRes.data) {
      return NextResponse.json({ error: 'MEETING_NOT_FOUND', message: 'Meeting not found' }, { status: 404 });
    }

    const meeting = meetingRes.data;

    // Cross-tenant protection
    if (meeting.tenantId !== tenantId) {
      return NextResponse.json({ error: 'MEETING_NOT_FOUND', message: 'Meeting not found' }, { status: 404 });
    }

    // Facilitator host ownership verification
    if (session.role === 'Facilitator') {
      const personnelRes = await getAuthoritativePersonnel().catch(() => null);
      const persId = personnelRes?.personnel?.id;
      if (!persId || meeting.facilitatorId !== persId) {
        return NextResponse.json(
          { error: 'FORBIDDEN', message: 'You are not authorized to invite participants to this meeting.' },
          { status: 403 }
        );
      }
    }

    if (!Array.isArray(recipients) || recipients.length === 0) {
      return NextResponse.json({ error: 'At least one recipient email is required' }, { status: 400 });
    }

    const cleanRecipients = recipients
      .map((r: string) => String(r).trim().toLowerCase())
      .filter((r: string) => r.includes('@'));

    if (cleanRecipients.length === 0) {
      return NextResponse.json({ error: 'No valid recipient email addresses provided' }, { status: 400 });
    }

    const isGoogleMeet = meeting.sfuProvider === 'google_meet' || (meeting.sfuProvider as string) === 'GOOGLE_MEET';
    const origin = process.env.NEXT_PUBLIC_APP_URL || 'https://app.clasptek.org';
    let meetUrl: string;
    if (isGoogleMeet) {
      // Phase 2B.6.53 (DEC-50-08 / DEC-50-09 / DEC-50-10): Validate stored Google Meet URL
      // strictly BEFORE email dispatch or fallback mailto generation.
      if (!meeting.providerRoomUrl || !meeting.providerRoomUrl.trim()) {
        return NextResponse.json(
          {
            error: 'NO_MEETING_URL',
            message: 'Google Meet conference URL is missing for this meeting.',
          },
          { status: 400 }
        );
      }
      // Phase 2B.6.58 (AUTH-1Z / PA-57-01 / DEC-50-09 & DEC-50-10):
      // Validate the exact stored Google Meet URL without trimming or rewriting.
      const storedMeetUrl = meeting.providerRoomUrl;
      if (!isValidGoogleMeetUrl(storedMeetUrl)) {
        return NextResponse.json(
          {
            error: 'INVALID_MEETING_URL',
            message: 'Google Meet conference URL is invalid or malformed.',
          },
          { status: 400 }
        );
      }
      meetUrl = storedMeetUrl;
    } else {
      meetUrl = `${origin}/meet/${meeting.publicId}`;
    }
    const platformName = isGoogleMeet ? 'Google Meet' : 'Clasptek LiveKit Classroom';

    const subject = `Invitation: ${meeting.title} — ${platformName}`;
    const inviteBody =
      message ||
      `You have been invited to join ${meeting.title}.\n\nPlatform: ${platformName}\nJoin link: ${meetUrl}`;

    // Check if an email dispatch provider API key is configured (e.g. RESEND_API_KEY)
    const resendKey = process.env.RESEND_API_KEY;

    if (resendKey) {
      // Send via Resend
      const resendRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: 'Clasptek Classroom <no-reply@clasptek.org>',
          to: cleanRecipients,
          subject,
          text: inviteBody,
        }),
      });

      if (resendRes.ok) {
        return NextResponse.json({
          success: true,
          configured: true,
          deliveredCount: cleanRecipients.length,
          feedback: `Email invitation dispatched to ${cleanRecipients.length} recipient(s).`,
        });
      }
    }

    // Server mailer not configured: return friendly feedback with mailto fallback
    const mailtoUrl = `mailto:${cleanRecipients.join(',')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(inviteBody)}`;

    return NextResponse.json({
      success: false,
      configured: false,
      fallbackMailto: mailtoUrl,
      message: 'Server email provider is not configured. Default email client has been prepared via mailto.',
      recipients: cleanRecipients,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
