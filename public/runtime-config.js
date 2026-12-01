// AUTH-46D-01: Fail-closed legacy static runtime configuration stub.
// Hardcoded production Supabase URLs and keys are prohibited in tracked static assets.
// The Next.js App Router runtime validates environment variables via lib/supabase/project-guard.ts.
// Legacy static HTML assets must never fall back silently to production in Preview/Staging.
(function () {
  if (typeof window === 'undefined') return;
  window.__CLASPTEK_ENV__ = Object.freeze({
    SUPABASE_URL: '',
    SUPABASE_PUBLISHABLE_KEY: '',
    CONFIG_STATUS: 'UNCONFIGURED_FAIL_CLOSED',
    LEGACY_STATIC_SUPABASE_DISABLED: true,
  });
})();
