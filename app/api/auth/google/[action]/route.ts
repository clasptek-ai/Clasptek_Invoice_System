/**
 * app/api/auth/google/[action]/route.ts
 *
 * Next.js 16 App Router bridge for Google OAuth 2.0 & Drive/Calendar endpoints (/api/auth/google/*).
 * Ensures local `next dev` / `next start` resolves the exact same authoritative handlers in:
 *   - api/auth/google/auth.js      (actions: start, status, disconnect, verify-repository, auth)
 *   - api/auth/google/callback.js  (action: callback)
 * as Vercel's vercel.json rewrites, preserving all OAuth state, preview isolation, RBAC, and secret protections.
 */

import { NextRequest } from 'next/server';
import { invokeLegacyNodeApiHandler } from '@/lib/utils/legacy-api-bridge';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function dispatchGoogleAuth(
  request: NextRequest,
  ctx: RouteContext<'/api/auth/google/[action]'>
) {
  const { action } = await ctx.params;
  const normalizedAction = (action || '').trim().toLowerCase();

  if (normalizedAction === 'callback') {
    return invokeLegacyNodeApiHandler(request, 'auth/google/callback.js');
  }

  const fixedAction = normalizedAction === 'auth' ? undefined : normalizedAction;
  return invokeLegacyNodeApiHandler(request, 'auth/google/auth.js', { fixedAction });
}

export async function GET(
  request: NextRequest,
  ctx: RouteContext<'/api/auth/google/[action]'>
) {
  return dispatchGoogleAuth(request, ctx);
}

export async function POST(
  request: NextRequest,
  ctx: RouteContext<'/api/auth/google/[action]'>
) {
  return dispatchGoogleAuth(request, ctx);
}

export async function OPTIONS(
  request: NextRequest,
  ctx: RouteContext<'/api/auth/google/[action]'>
) {
  return dispatchGoogleAuth(request, ctx);
}
