'use client';

/**
 * app/accept-invite/page.tsx
 * Standalone Invitation Acceptance Screen (FR-11B.4)
 *
 * SECURITY INVARIANTS:
 * - Reads secret token ONLY from the URL fragment (#token=...), never query params.
 * - Immediately strips the fragment from browser history via history.replaceState.
 * - Never sends the raw token in headers, query strings, logs, or analytics.
 * - Requires a verified Supabase Auth session and submits token strictly via POST body.
 */

import React, { useEffect, useState, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { getSupabaseBrowserClient, isSupabaseConfigured } from '@/lib/supabase/client';

type Stage = 'loading' | 'ready' | 'submitting' | 'success' | 'error' | 'unauthenticated';

function AcceptInviteContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [stage, setStage] = useState<Stage>('loading');
  const [tenantId, setTenantId] = useState<string>('');
  const [inviteToken, setInviteToken] = useState<string>('');
  const [userEmail, setUserEmail] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [newPassword, setNewPassword] = useState<string>('');
  const [confirmPassword, setConfirmPassword] = useState<string>('');

  useEffect(() => {
    let active = true;

    async function init() {
      if (typeof window === 'undefined') return;
      const tId = (searchParams.get('tenant') || '').trim();
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const rawTok = (hashParams.get('token') || '').trim();

      // Strip fragment immediately to prevent browser history / referrer leakage
      if (window.location.hash.includes('token=')) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }

      if (!active) return;
      setTenantId(tId);
      setInviteToken(rawTok);

      if (!isSupabaseConfigured()) {
        setErrorMessage('Authentication service is not configured.');
        setStage('error');
        return;
      }

      const supabase = getSupabaseBrowserClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!active) return;
      if (!user) {
        setStage('unauthenticated');
        return;
      }

      setUserEmail(user.email || '');
      if (!tId || !rawTok) {
        setErrorMessage(
          'This invitation link is missing required verification details. Please open the full invitation link from your email or contact your administrator.'
        );
        setStage('error');
        return;
      }

      setStage('ready');
    }

    init();
    return () => {
      active = false;
    };
  }, [searchParams]);

  async function handleAccept(e: React.FormEvent) {
    e.preventDefault();
    setErrorMessage('');

    if (newPassword || confirmPassword) {
      if (newPassword.length < 12) {
        setErrorMessage('Password must be at least 12 characters long.');
        return;
      }
      if (newPassword !== confirmPassword) {
        setErrorMessage('Passwords do not match.');
        return;
      }
    }

    setStage('submitting');
    try {
      const supabase = getSupabaseBrowserClient();
      if (newPassword) {
        const { error: pwErr } = await supabase.auth.updateUser({ password: newPassword });
        if (pwErr) {
          setErrorMessage(pwErr.message || 'Unable to set password.');
          setStage('ready');
          return;
        }
      }

      const res = await fetch('/api/auth/accept-invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantId, token: inviteToken }),
      });

      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload?.success) {
        setErrorMessage(payload?.error || 'Invitation acceptance failed.');
        setStage('error');
        return;
      }

      setInviteToken('');
      setNewPassword('');
      setConfirmPassword('');
      setStage('success');
    } catch {
      setErrorMessage('Network error while accepting invitation. Please try again.');
      setStage('ready');
    }
  }

  async function handleSignOut() {
    if (isSupabaseConfigured()) {
      const supabase = getSupabaseBrowserClient();
      await supabase.auth.signOut();
    }
    router.push('/login');
  }

  return (
    <main className="min-h-screen flex items-center justify-center p-6 bg-slate-50">
      <div className="w-full max-w-md bg-white rounded-xl shadow-sm border border-slate-200 p-8">
        <h1 className="text-xl font-semibold text-slate-900 mb-2">Accept Organization Invitation</h1>
        {stage === 'loading' && <p className="text-sm text-slate-600">Verifying invitation session...</p>}

        {stage === 'unauthenticated' && (
          <div className="space-y-4">
            <p className="text-sm text-slate-600">
              Please sign in with the invited email address or open the invitation link directly from your email.
            </p>
            <button
              type="button"
              onClick={() => router.push('/login')}
              className="w-full py-2.5 px-4 rounded-lg bg-slate-900 text-white text-sm font-medium"
            >
              Go to Sign In
            </button>
          </div>
        )}

        {(stage === 'ready' || stage === 'submitting') && (
          <form onSubmit={handleAccept} className="space-y-4">
            <p className="text-sm text-slate-600">
              Signed in as <span className="font-medium text-slate-900">{userEmail}</span>. Confirm your invitation to
              activate your organization membership.
            </p>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="invite-password">
                Set Password (optional if already set, min 12 chars)
              </label>
              <input
                id="invite-password"
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                autoComplete="new-password"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="invite-confirm-password">
                Confirm Password
              </label>
              <input
                id="invite-confirm-password"
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                autoComplete="new-password"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            {errorMessage && <p className="text-sm text-red-700 bg-red-50 rounded-lg p-3">{errorMessage}</p>}
            <button
              type="submit"
              disabled={stage === 'submitting'}
              className="w-full py-2.5 px-4 rounded-lg bg-slate-900 text-white text-sm font-medium disabled:opacity-60"
            >
              {stage === 'submitting' ? 'Activating Account...' : 'Accept Invitation & Activate'}
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="w-full py-2 px-4 rounded-lg border border-slate-300 text-slate-700 text-sm"
            >
              Sign Out
            </button>
          </form>
        )}

        {stage === 'error' && (
          <div className="space-y-4">
            <p className="text-sm text-red-700 bg-red-50 rounded-lg p-3">{errorMessage}</p>
            <button
              type="button"
              onClick={handleSignOut}
              className="w-full py-2.5 px-4 rounded-lg border border-slate-300 text-slate-700 text-sm font-medium"
            >
              Sign Out
            </button>
          </div>
        )}

        {stage === 'success' && (
          <div className="space-y-4">
            <p className="text-sm text-emerald-800 bg-emerald-50 rounded-lg p-3">
              Your organization membership has been activated. You can now enter the workspace.
            </p>
            <button
              type="button"
              onClick={() => router.push('/')}
              className="w-full py-2.5 px-4 rounded-lg bg-slate-900 text-white text-sm font-medium"
            >
              Continue to Workspace
            </button>
          </div>
        )}
      </div>
    </main>
  );
}

export default function AcceptInvitePage() {
  return (
    <Suspense fallback={<div className="min-h-screen flex items-center justify-center text-sm text-slate-600">Loading...</div>}>
      <AcceptInviteContent />
    </Suspense>
  );
}
