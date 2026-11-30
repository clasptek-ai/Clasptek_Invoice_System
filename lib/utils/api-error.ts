/**
 * lib/utils/api-error.ts — Centralized API Error Sanitizer
 *
 * Prevents internal PostgreSQL table/column/constraint names or stack traces
 * from leaking to API callers in production while preserving full diagnostic
 * logs with a correlation reference ID server-side.
 */

import crypto from 'crypto';
import { NextResponse } from 'next/server';

export function sanitizeApiError(
  err: unknown,
  fallbackMessage: string = 'An unexpected server error occurred. Please try again.'
): { message: string; ref: string } {
  const ref = `err_${crypto.randomBytes(4).toString('hex')}`;
  const rawMessage = err instanceof Error ? err.message : String(err || '');

  console.error(`[API_ERROR ${ref}]`, err);

  if (process.env.NODE_ENV === 'development' && rawMessage) {
    return { message: rawMessage, ref };
  }

  // Never leak raw Postgres/PostgREST internals in production responses
  const looksInternal =
    /\b(relation|column|constraint|violates|syntax error|pgrst|postgres|rls|row-level security|schema)\b/i.test(
      rawMessage
    );

  if (looksInternal || !rawMessage) {
    return { message: fallbackMessage, ref };
  }

  return { message: fallbackMessage, ref };
}

export function apiErrorResponse(
  err: unknown,
  status: number = 500,
  fallbackMessage: string = 'An unexpected server error occurred. Please try again.'
): NextResponse {
  const { message, ref } = sanitizeApiError(err, fallbackMessage);
  return NextResponse.json(
    { success: false, error: message, ref },
    { status }
  );
}
