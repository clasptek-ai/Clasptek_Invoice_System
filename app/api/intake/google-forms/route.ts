/**
 * app/api/intake/google-forms/route.ts
 * Next.js 16 App Router bridge mirroring vercel.json rewrite -> /api/admin?action=google-forms-intake
 */

import { NextRequest } from 'next/server';
import { invokeLegacyNodeApiHandler } from '@/lib/utils/legacy-api-bridge';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  return invokeLegacyNodeApiHandler(request, 'admin.js', {
    fixedAction: 'google-forms-intake',
  });
}

export async function OPTIONS(request: NextRequest) {
  return invokeLegacyNodeApiHandler(request, 'admin.js', {
    fixedAction: 'google-forms-intake',
  });
}
