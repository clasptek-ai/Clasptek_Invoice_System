/**
 * app/meetings/page.tsx — Phase 5
 * Server Component: Clasptek Meeting Operations
 */

import { redirect } from 'next/navigation';
import { getAuthoritativeSession } from '@/lib/auth/server';
import { createServerClient } from '@/lib/supabase/server';
import { getMeetings } from '@/lib/meetings/queries';
import { getGoogleDriveStatus } from '@/lib/meetings/google-drive';
import { getTrainingCohorts } from '@/lib/training/queries';
import { MeetingsPageClient } from './MeetingsPageClient';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Meetings & Live Video Operations — Clasptek Portal',
  description: 'Native browser video meeting rooms for Clasptek live classrooms, cohort lectures, and facilitator sessions.',
};

interface PageProps {
  searchParams: Promise<Record<string, string>>;
}

export default async function MeetingsPage({ searchParams }: PageProps) {
  const session = await getAuthoritativeSession();

  if (!session) {
    redirect('/login?next=/meetings');
  }

  const allowedRoles = ['Super Admin', 'Finance Manager', 'Facilitator'];
  if (!allowedRoles.includes(session.role)) {
    redirect('/dashboard');
  }

  const supabase = await createServerClient();

  const params = await searchParams;
  const subTab = params.subTab || 'all';
  const searchQuery = params.search || '';

  const [meetingsRes, driveStatus, cohortsRes, personnelRes, progRes] = await Promise.all([
    getMeetings({ subTab, search: searchQuery }),
    getGoogleDriveStatus(session.tenantId),
    getTrainingCohorts(),
    supabase
      .from('personnel')
      .select('id, full_name, first_name, last_name, employee_type')
      .eq('tenant_id', session.tenantId),
    supabase.from('programmes').select('id, name').eq('tenant_id', session.tenantId),
  ]);

  const loadError =
    cohortsRes.error ||
    meetingsRes.error ||
    personnelRes.error?.message ||
    progRes.error?.message ||
    null;

  const meetings = meetingsRes.data || [];
  const cohorts = cohortsRes.data || [];
  const personnel = (personnelRes.data || []).map(
    (p: { id: string; full_name?: string; first_name?: string; last_name?: string; employee_type?: string }) => ({
      id: p.id,
      name: p.full_name || `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Facilitator',
      role: p.employee_type === 'facilitator' ? 'Facilitator' : 'Staff',
    })
  );
  const programmes = progRes.data || [];

  const userName =
    (session.user.user_metadata?.full_name as string) ||
    (session.user.user_metadata?.name as string) ||
    session.user.email ||
    'User';

  return (
    <>
      {loadError && (
        <div
          role="alert"
          style={{
            margin: '16px 28px 0',
            padding: '12px 16px',
            borderRadius: 6,
            fontSize: 13,
            fontWeight: 600,
            background: '#FEF2F2',
            border: '1px solid #FECACA',
            color: '#991B1B',
          }}
        >
          Database Error Loading Meetings Workspace: {loadError}
        </div>
      )}
      <MeetingsPageClient
        initialMeetings={meetings}
        initialDriveStatus={driveStatus}
        cohorts={cohorts}
        personnel={personnel}
        programmes={programmes}
        currentSubTab={subTab}
        currentSearch={searchQuery}
        currentUser={{
          id: session.user.id,
          email: session.user.email || '',
          name: userName,
          role: session.role,
        }}
      />
    </>
  );
}
