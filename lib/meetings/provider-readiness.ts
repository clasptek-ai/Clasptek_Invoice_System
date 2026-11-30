/**
 * lib/meetings/provider-readiness.ts — Phase 2B.6.47 (AUTH-1O / F-46-01)
 * Shared server-side provider-readiness validation for meeting start & join entry points.
 *
 * Keeps provider-readiness checks consistent across:
 *   - POST /api/meetings/action (START_MEETING / START)
 *   - POST /api/meetings/join
 *
 * Invariants:
 * - Zero database writes, zero token minting, zero external network calls.
 * - Never exposes credentials, signing keys, tokens, or raw environment configuration in errors.
 * - Preserves existing Phase 2B.6.45 provider contracts ('livekit' and 'google_meet' only; no fallback).
 */

import { getSFUService } from '@/lib/meetings/sfu';
import { isValidGoogleMeetUrl } from '@/lib/meetings/google-meet-url';
import type { Meeting } from '@/types/meetings';

export type MeetingProviderReadinessInput = Pick<
  Meeting,
  'id' | 'publicId' | 'title' | 'sfuProvider' | 'providerRoomUrl'
>;

export type MeetingProviderReadinessResult =
  | {
      ready: true;
      provider: 'google_meet';
      redirectUrl: string;
    }
  | {
      ready: true;
      provider: 'livekit';
    }
  | {
      ready: false;
      status: number;
      error: string;
      message: string;
    };

export interface ProviderReadinessOptions {
  /**
   * When true (default), verifies LiveKit service configuration & preview policy
   * via getSFUService() (and in-memory createRoom guard if present) without minting tokens.
   * Callers that immediately perform LiveKit token generation (e.g. join route) may pass false
   * to avoid double-checking LiveKit before their own token-issuance error handler.
   */
  verifyLiveKitConfig?: boolean;
}

export async function validateMeetingProviderReadiness(
  meeting: MeetingProviderReadinessInput,
  options: ProviderReadinessOptions = {}
): Promise<MeetingProviderReadinessResult> {
  if (!meeting.sfuProvider || !String(meeting.sfuProvider).trim()) {
    return {
      ready: false,
      status: 400,
      error: 'PROVIDER_REQUIRED',
      message: 'Meeting provider configuration is missing for this meeting.',
    };
  }

  if (meeting.sfuProvider !== 'livekit' && meeting.sfuProvider !== 'google_meet') {
    return {
      ready: false,
      status: 400,
      error: 'PROVIDER_UNSUPPORTED',
      message: `The meeting provider '${meeting.sfuProvider}' is not supported.`,
    };
  }

  if (meeting.sfuProvider === 'google_meet') {
    if (!meeting.providerRoomUrl || !meeting.providerRoomUrl.trim()) {
      return {
        ready: false,
        status: 400,
        error: 'NO_MEETING_URL',
        message: 'Google Meet conference URL is missing for this meeting.',
      };
    }

    // Phase 2B.6.58 (AUTH-1Z / PA-57-01 / DEC-50-09 & DEC-50-10):
    // Validate the exact stored Google Meet URL without trimming or rewriting.
    const storedUrl = meeting.providerRoomUrl;
    if (!isValidGoogleMeetUrl(storedUrl)) {
      return {
        ready: false,
        status: 400,
        error: 'INVALID_MEETING_URL',
        message: 'Google Meet conference URL is invalid or malformed.',
      };
    }

    return {
      ready: true,
      provider: 'google_meet',
      redirectUrl: storedUrl,
    };
  }

  // LiveKit provider readiness check (configuration & preview guard; zero external calls, no token minting)
  if (options.verifyLiveKitConfig !== false) {
    try {
      const sfu = getSFUService();
      if (!sfu) {
        return {
          ready: false,
          status: 503,
          error: 'SERVICE_UNCONFIGURED',
          message: 'The video meeting service is not configured. Please contact an administrator.',
        };
      }
      if (typeof sfu.createRoom === 'function') {
        await sfu.createRoom({
          roomId: meeting.publicId || meeting.id,
          roomTitle: meeting.title || 'Meeting',
        });
      }
    } catch (providerErr: unknown) {
      const statusCode =
        typeof (providerErr as { statusCode?: unknown })?.statusCode === 'number'
          ? (providerErr as { statusCode: number }).statusCode
          : 503;
      const rawCode =
        typeof (providerErr as { code?: unknown })?.code === 'string'
          ? (providerErr as { code: string }).code
          : null;
      const rawMsg = providerErr instanceof Error ? providerErr.message : '';
      const isMissingConfig =
        rawCode === 'CONFIGURATION_ERROR' ||
        rawMsg.includes('CONFIGURATION_ERROR') ||
        rawMsg.toLowerCase().includes('missing');

      const errCode = rawCode || (isMissingConfig ? 'SERVICE_UNCONFIGURED' : 'PROVIDER_INIT_FAILED');
      const safeMessage =
        rawCode === 'LIVEKIT_PREVIEW_DENIED' || rawCode === 'LIVEKIT_PREVIEW_CONFIG_ERROR'
          ? 'LiveKit is not authorized for this preview environment. Please contact an administrator.'
          : isMissingConfig
            ? 'The video meeting service is not configured. Please contact an administrator.'
            : 'Unable to verify meeting provider readiness.';

      return {
        ready: false,
        status: statusCode,
        error: errCode,
        message: safeMessage,
      };
    }
  }

  return {
    ready: true,
    provider: 'livekit',
  };
}
