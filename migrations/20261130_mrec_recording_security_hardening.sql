-- =============================================================================
-- CLASPTEK MEETINGS & RECORDING SUBSYSTEM — M-REC SECURITY HARDENING MIGRATION
-- MIGRATION: 20261130_mrec_recording_security_hardening.sql
-- Phase:     2B.6.72 (AUTH-33) — Isolated M-REC Remediation Group Only
-- Status:    LOCAL CANDIDATE ONLY — UNEXECUTED (DO NOT AUTO-APPLY)
--
-- Scope (STRICTLY LIMITED TO 4 RECORDING TABLES + 1 VERIFIED AUDIT SEQUENCE):
--   1. public.meeting_recording_processing_claims
--   2. public.meeting_recording_consent_sessions
--   3. public.meeting_recording_consents
--   4. public.meeting_recording_consent_audit_log
--   5. public.meeting_recording_consent_audit_log_id_seq
--
-- Findings Remediated (Evidenced Live in AUTH-31, Reconciled in AUTH-32):
--   - F-69-03: Removes overbroad tenant-wide FOR ALL / SELECT / INSERT
--              authenticated policies exposing claim_token, participant consent
--              records/user-agents, and allowing consent tampering or audit
--              ledger forgery via direct PostgREST access.
--   - F-70-01: Removes residual TRUNCATE and PostgreSQL 17 MAINTAIN privileges
--              (which bypass RLS) and sequence privileges left granted to anon
--              and authenticated by 20261010_meeting_recording_consent_audit.sql.
--
-- Explicit Negative Scope (NOT MODIFIED BY THIS MIGRATION):
--   - public.meetings, public.meeting_guest_requests (M-GUEST),
--     public.meeting_participants, public.meeting_attendance,
--     public.meeting_chat_messages (M-UNUSED),
--     public.meeting_recording_reconciliation_cursor (already service_role-only),
--     public.google_drive_connections, public.oauth_states (already service_role-only),
--     students/enquiries/personnel/cohorts/training_sessions,
--     public.is_staff() or any auth/RBAC/recording RPC functions,
--     global pg_default_acl default privileges.
--
-- Compatibility & Ownership Guarantees:
--   - Table and sequence ownership (postgres) is preserved untouched.
--   - All five recording/reconciliation RPCs run as SECURITY DEFINER owned by
--     postgres and are already restricted to service_role.
--   - All application consumers in lib/meetings/recording-service.ts execute
--     exclusively via createSupabaseServiceClient() (service_role, rolbypassrls=true).
--   - Zero direct anon or authenticated client consumers exist for these 5 objects.
--   - Idempotent: every statement (ENABLE RLS, DROP POLICY IF EXISTS, REVOKE ALL,
--     GRANT) is safely re-runnable within an atomic BEGIN/COMMIT transaction.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. public.meeting_recording_processing_claims
-- Security purpose:
--   Isolates worker fencing tokens (claim_token) and processing leases strictly
--   to trusted server-side workflows. Eliminates direct authenticated/anon
--   SELECT/INSERT/UPDATE/DELETE/TRUNCATE/MAINTAIN exposure (F-69-03).
-- -----------------------------------------------------------------------------
ALTER TABLE public.meeting_recording_processing_claims ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "processing_claims_tenant_isolation"
    ON public.meeting_recording_processing_claims;

-- Revoke ALL table privileges (SELECT, INSERT, UPDATE, DELETE, TRUNCATE,
-- REFERENCES, TRIGGER, and PostgreSQL 17 MAINTAIN) from runtime roles.
REVOKE ALL PRIVILEGES
    ON TABLE public.meeting_recording_processing_claims
    FROM PUBLIC, anon, authenticated, service_role;

-- Preserve minimum required DML privileges for trusted server-side service_role
-- (owner postgres retains full ownership; RPCs run as SECURITY DEFINER postgres).
GRANT SELECT, INSERT, UPDATE, DELETE
    ON TABLE public.meeting_recording_processing_claims
    TO service_role;

-- -----------------------------------------------------------------------------
-- 2. public.meeting_recording_consent_sessions
-- Security purpose:
--   Prevents ordinary authenticated tenant users from reading, altering,
--   truncating, or deleting authoritative recording consent session state.
--   Preserves server-side SELECT/INSERT/UPDATE for recording-service.ts.
-- -----------------------------------------------------------------------------
ALTER TABLE public.meeting_recording_consent_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "consent_sessions_tenant_isolation"
    ON public.meeting_recording_consent_sessions;

REVOKE ALL PRIVILEGES
    ON TABLE public.meeting_recording_consent_sessions
    FROM PUBLIC, anon, authenticated, service_role;

-- Legitimate server-side consumers perform SELECT, INSERT, and UPDATE only
-- (no direct DELETE, TRUNCATE, REFERENCES, TRIGGER, or MAINTAIN required).
GRANT SELECT, INSERT, UPDATE
    ON TABLE public.meeting_recording_consent_sessions
    TO service_role;

-- -----------------------------------------------------------------------------
-- 3. public.meeting_recording_consents
-- Security purpose:
--   Protects per-participant consent evidence, names, withdrawal reasons, and
--   user-agent metadata from unauthorized direct read, tampering, deletion,
--   truncation, or maintenance operations by ordinary tenant users.
-- -----------------------------------------------------------------------------
ALTER TABLE public.meeting_recording_consents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "consents_tenant_isolation"
    ON public.meeting_recording_consents;

REVOKE ALL PRIVILEGES
    ON TABLE public.meeting_recording_consents
    FROM PUBLIC, anon, authenticated, service_role;

-- Legitimate server-side consumers perform SELECT, INSERT, and UPDATE
-- (historical consent evidence is not directly deleted by service_role).
GRANT SELECT, INSERT, UPDATE
    ON TABLE public.meeting_recording_consents
    TO service_role;

-- -----------------------------------------------------------------------------
-- 4. public.meeting_recording_consent_audit_log (Append-Only Audit Ledger)
-- Security purpose:
--   Eliminates unauthorized SELECT, forged INSERT, UPDATE, DELETE, RLS-bypassing
--   TRUNCATE, and PostgreSQL 17 MAINTAIN by PUBLIC, anon, and authenticated
--   (F-69-03 & F-70-01). Enforces strict append-only privileges (SELECT, INSERT
--   only) even for service_role to protect historical compliance evidence.
-- -----------------------------------------------------------------------------
ALTER TABLE public.meeting_recording_consent_audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "consent_audit_tenant_isolation"
    ON public.meeting_recording_consent_audit_log;
DROP POLICY IF EXISTS "consent_audit_select_tenant_isolation"
    ON public.meeting_recording_consent_audit_log;
DROP POLICY IF EXISTS "consent_audit_insert_tenant_isolation"
    ON public.meeting_recording_consent_audit_log;

REVOKE ALL PRIVILEGES
    ON TABLE public.meeting_recording_consent_audit_log
    FROM PUBLIC, anon, authenticated, service_role;

-- Strictly append-only for trusted server-side service_role:
-- UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, and MAINTAIN remain revoked.
GRANT SELECT, INSERT
    ON TABLE public.meeting_recording_consent_audit_log
    TO service_role;

-- -----------------------------------------------------------------------------
-- 5. public.meeting_recording_consent_audit_log_id_seq
-- Security purpose:
--   Backing BIGSERIAL sequence for meeting_recording_consent_audit_log.id.
--   Revokes USAGE, SELECT, and UPDATE from PUBLIC, anon, and authenticated
--   (F-70-01). Grants only USAGE and SELECT to service_role so nextval() during
--   legitimate INSERT and currval() continue working while preventing setval().
-- -----------------------------------------------------------------------------
REVOKE ALL PRIVILEGES
    ON SEQUENCE public.meeting_recording_consent_audit_log_id_seq
    FROM PUBLIC, anon, authenticated, service_role;

GRANT USAGE, SELECT
    ON SEQUENCE public.meeting_recording_consent_audit_log_id_seq
    TO service_role;

COMMIT;
