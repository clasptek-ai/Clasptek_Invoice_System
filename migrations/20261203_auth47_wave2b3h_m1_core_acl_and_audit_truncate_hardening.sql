BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ============================================================================
-- COMPONENT A — D1–D7 Core Table Least-Privilege ACLs
-- (Clears all 8 PG17 table privileges: S, I, U, D, T, R, G, M before minimal GRANTs)
-- ============================================================================

-- D1: public.finance_audit_log
REVOKE ALL PRIVILEGES ON TABLE public.finance_audit_log FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.finance_audit_log TO authenticated;
GRANT INSERT ON TABLE public.finance_audit_log TO service_role;

-- D2 & D3: public.tenants (authenticated = NONE, service_role = NONE)
REVOKE ALL PRIVILEGES ON TABLE public.tenants FROM PUBLIC, anon, authenticated, service_role;

-- D4 & D5: public.profiles (authenticated = NONE; service_role = SELECT, INSERT, DELETE)
REVOKE ALL PRIVILEGES ON TABLE public.profiles FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON TABLE public.profiles TO service_role;

-- D6 & D7: public.tenant_memberships (authenticated = SELECT, INSERT, UPDATE; service_role = NONE)
REVOKE ALL PRIVILEGES ON TABLE public.tenant_memberships FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.tenant_memberships TO authenticated;

-- ============================================================================
-- COMPONENT B — Dedicated Statement-Level Audit-Log TRUNCATE Protection
-- (Existing public.enforce_audit_immutability() & trg_audit_immutability UNTOUCHED)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.enforce_audit_immutability_truncate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'SECURITY VIOLATION: The financial audit log is strictly immutable and append-only. TRUNCATE operations are prohibited.'
    USING ERRCODE = 'P0001';
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_audit_immutability_truncate() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_audit_immutability_truncate ON public.finance_audit_log;
CREATE TRIGGER trg_audit_immutability_truncate
  BEFORE TRUNCATE ON public.finance_audit_log
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.enforce_audit_immutability_truncate();

-- ============================================================================
-- COMPONENT C — Default-Privilege Remediation (FOR ROLE postgres ONLY)
-- (FOR ROLE supabase_admin explicitly EXCLUDED; database TEMP explicitly EXCLUDED)
-- ============================================================================
-- C1. Global (defaclnamespace = 0): revoke implicit PUBLIC EXECUTE on future postgres functions across ALL schemas
ALTER DEFAULT PRIVILEGES FOR ROLE postgres
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- C2. Schema public: revoke all default privileges on future postgres tables, sequences, and functions
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
