'use client';

/**
 * components/layout/AuthGate.tsx
 * Authorization Gate Before Protected Workspace Rendering (FR-11B.4)
 *
 * SECURITY INVARIANTS:
 * - Never renders protected dashboard content, sidebar, or role badges when
 *   active organization membership is not resolved.
 * - Never displays a default STAFF role fallback.
 * - Always provides a functional Sign Out action even when membership resolution fails.
 */

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth/context';
import { getSupabaseBrowserClient, isSupabaseConfigured } from '@/lib/supabase/client';

type GateStatus =
  | 'loading'
  | 'authorized'
  | 'unauthenticated'
  | 'invitation_pending'
  | 'activation_pending'
  | 'suspended'
  | 'no_membership'
  | 'ambiguous_tenant'
  | 'verification_error';

const STATUS_COPY: Record<Exclude<GateStatus, 'loading' | 'authorized' | 'unauthenticated'>, { title: string; body: string }> = {
  invitation_pending: {
    title: 'Invitation Pending Acceptance',
    body: 'Your email address has not yet been confirmed. Please open the invitation link sent to your email to accept your invitation.',
  },
  activation_pending: {
    title: 'Account Activation Pending',
    body: 'Your email is confirmed, but your organization membership has not yet been activated. Please open your invitation link or contact your organization administrator.',
  },
  suspended: {
    title: 'Account Suspended',
    body: 'Your access to this organization has been suspended. Please contact your organization administrator for assistance.',
  },
  no_membership: {
    title: 'No Authorized Organization Access',
    body: 'Your account does not have an active membership in any authorized organization.',
  },
  ambiguous_tenant: {
    title: 'Multiple Organizations Found',
    body: 'Your account belongs to multiple organizations. Please select a single organization context before continuing.',
  },
  verification_error: {
    title: 'Temporary Verification Error',
    body: 'We could not verify your organization membership right now. Please try again in a moment.',
  },
};

export function AuthGate({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const { isAuthenticated, isLoading, role, user, error, signOut } = useAuth();
  const [status, setStatus] = useState<GateStatus>('loading');

  useEffect(() => {
    let active = true;

    async function inspectMembership() {
      if (isLoading) {
        if (active) setStatus('loading');
        return;
      }

      if (isAuthenticated && user && role) {
        if (active) setStatus('authorized');
        return;
      }

      if (!isSupabaseConfigured()) {
        if (active) setStatus('unauthenticated');
        return;
      }

      try {
        const supabase = getSupabaseBrowserClient();
        const {
          data: { user: authUser },
          error: authErr,
        } = await supabase.auth.getUser();

        if (!active) return;
        if (authErr || !authUser) {
          setStatus('unauthenticated');
          return;
        }

        const { data: memberships, error: memErr } = await supabase
          .from('tenant_memberships')
          .select('status, tenant_id')
          .eq('user_id', authUser.id);

        if (!active) return;
        if (memErr) {
          setStatus('verification_error');
          return;
        }

        const rows = Array.isArray(memberships) ? memberships : [];
        if (rows.length === 0) {
          setStatus('no_membership');
          return;
        }

        const activeRows = rows.filter((r) => String(r.status || '').toLowerCase() === 'active');
        if (activeRows.length > 1) {
          setStatus('ambiguous_tenant');
          return;
        }

        const invitedRows = rows.filter((r) => String(r.status || '').toLowerCase() === 'invited');
        if (invitedRows.length > 0) {
          setStatus(authUser.email_confirmed_at ? 'activation_pending' : 'invitation_pending');
          return;
        }

        const suspendedRows = rows.filter((r) => String(r.status || '').toLowerCase() === 'suspended');
        if (suspendedRows.length > 0) {
          setStatus('suspended');
          return;
        }

        setStatus(error ? 'verification_error' : 'no_membership');
      } catch {
        if (active) setStatus('verification_error');
      }
    }

    inspectMembership();
    return () => {
      active = false;
    };
  }, [isAuthenticated, isLoading, role, user, error]);

  async function handleSignOut() {
    try {
      await signOut();
    } finally {
      router.push('/login');
    }
  }

  if (status === 'authorized') {
    return <>{children}</>;
  }

  if (status === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-sm text-slate-600">
        Verifying workspace authorization...
      </div>
    );
  }

  if (status === 'unauthenticated') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
        <div className="w-full max-w-md bg-white rounded-xl border border-slate-200 shadow-sm p-8 text-center space-y-4">
          <h1 className="text-lg font-semibold text-slate-900">Sign In Required</h1>
          <p className="text-sm text-slate-600">Please sign in to access your authorized workspace.</p>
          <button
            type="button"
            onClick={() => router.push('/login')}
            className="w-full py-2.5 px-4 rounded-lg bg-slate-900 text-white text-sm font-medium"
          >
            Go to Sign In
          </button>
        </div>
      </div>
    );
  }

  const copy = STATUS_COPY[status];
  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
      <div className="w-full max-w-md bg-white rounded-xl border border-slate-200 shadow-sm p-8 space-y-4">
        <h1 className="text-lg font-semibold text-slate-900">{copy.title}</h1>
        <p className="text-sm text-slate-600">{copy.body}</p>
        <div className="flex flex-col gap-2 pt-2">
          {status === 'verification_error' && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="w-full py-2.5 px-4 rounded-lg bg-slate-900 text-white text-sm font-medium"
            >
              Retry Verification
            </button>
          )}
          <button
            type="button"
            onClick={handleSignOut}
            className="w-full py-2.5 px-4 rounded-lg border border-slate-300 text-slate-700 text-sm font-medium"
          >
            Sign Out
          </button>
        </div>
      </div>
    </div>
  );
}
