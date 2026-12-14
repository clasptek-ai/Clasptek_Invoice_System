/**
 * app/api/admin/provision-user/route.ts
 * Next.js 16 App Router bridge mirroring vercel.json rewrite -> /api/admin?action=provision-user
 */

import { NextRequest } from 'next/server';
import { invokeLegacyNodeApiHandler } from '@/lib/utils/legacy-api-bridge';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  return invokeLegacyNodeApiHandler(request, 'admin.js', {
    fixedAction: 'provision-user',
  });
}

export async function OPTIONS(request: NextRequest) {
  return invokeLegacyNodeApiHandler(request, 'admin.js', {
    fixedAction: 'provision-user',
  });
}
