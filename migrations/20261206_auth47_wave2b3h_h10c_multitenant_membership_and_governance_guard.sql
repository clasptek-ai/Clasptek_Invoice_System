-- ==============================================================================
-- CLASPTEK AUTH-47 — Wave 2B-3D.3H.10C Companion Migration
-- File: migrations/20261206_auth47_wave2b3h_h10c_multitenant_membership_and_governance_guard.sql
-- Status: LOCAL REPOSITORY ONLY — UNAPPLIED PENDING SEPARATELY AUTHORIZED EXECUTION
--
-- Required Execution Order (Strictly Ordered):
--   1. migrations/20261202_auth47_wave2b3b_governance_rpc_option_b.sql
--   2. migrations/20261203_auth47_wave2b3h_m1_core_acl_and_audit_truncate_hardening.sql (M1)
--   3. migrations/20261206_auth47_wave2b3h_h10c_multitenant_membership_and_governance_guard.sql (THIS FILE)
--
-- Scope & Authorization (DEC-H10C-01, DEC-H10C-06, DEC-H10C-08):
--   1. Enables multi-tenant own-membership visibility (memberships_own_read) so
--      authenticated callers can inspect their own tenant_memberships rows across
--      tenants without service_role table privileges (preserving M1 D7).
--   2. Introduces narrow SECURITY DEFINER tenant-scoped authorization helpers
--      (public.is_super_admin_in_tenant, public.is_tenant_membership_reader) with
--      fixed search_path = pg_catalog, public and explicit authenticated-only EXECUTE
--      ACLs (compatible with M1 Component C default-privilege hardening).
--   3. Updates tenant_memberships RLS policies (memberships_tenant_read,
--      memberships_super_admin_insert, memberships_super_admin_update) to evaluate
--      caller authority explicitly against the target row's tenant_id rather than
--      unordered LIMIT 1 public.get_auth_tenant_id().
--   4. Installs BEFORE UPDATE governance-bypass prevention trigger
--      (public.enforce_tenant_membership_governance_guard /
--      trg_tenant_membership_governance_guard) blocking tenant_id/user_id mutation,
--      invalid canonical role/status writes, direct authenticated Super Admin
--      demotion/suspension outside public.demote_or_suspend_super_admin, and
--      enforcing serialized advisory-locked self-demotion and last-Super-Admin
--      protection across all UPDATE paths.
--
-- Explicit Exclusions Preserved:
--   - Does NOT modify M1 table ACLs (D1-D7 remain untouched).
--   - Does NOT modify public.is_staff(), public.get_auth_tenant_id(),
--     public.get_auth_user_role(), or public.demote_or_suspend_super_admin().
--   - Does NOT modify unrelated application-table RLS policies or AUTH-35 objects.
-- ==============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. Narrow Tenant-Scoped Authorization Helpers (SECURITY DEFINER, fixed search_path)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_super_admin_in_tenant(p_tenant_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
  SELECT CASE
    WHEN p_tenant_id IS NULL OR auth.uid() IS NULL THEN FALSE
    ELSE EXISTS (
      SELECT 1
      FROM public.tenant_memberships tm
      WHERE tm.tenant_id = p_tenant_id
        AND tm.user_id = auth.uid()
        AND tm.role = 'SUPER_ADMIN'
        AND tm.status = 'active'
    )
  END;
$$;

REVOKE ALL ON FUNCTION public.is_super_admin_in_tenant(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_super_admin_in_tenant(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.is_tenant_membership_reader(p_tenant_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
  SELECT CASE
    WHEN p_tenant_id IS NULL OR auth.uid() IS NULL THEN FALSE
    ELSE EXISTS (
      SELECT 1
      FROM public.tenant_memberships tm
      WHERE tm.tenant_id = p_tenant_id
        AND tm.user_id = auth.uid()
        AND tm.role IN ('SUPER_ADMIN', 'FINANCE_MANAGER')
        AND tm.status = 'active'
    )
  END;
$$;

REVOKE ALL ON FUNCTION public.is_tenant_membership_reader(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_tenant_membership_reader(UUID) TO authenticated;

-- ------------------------------------------------------------------------------
-- 2. Multi-Tenant RLS Policies on public.tenant_memberships ONLY
-- ------------------------------------------------------------------------------
ALTER TABLE public.tenant_memberships ENABLE ROW LEVEL SECURITY;

-- Own-membership visibility across tenants (active, invited, suspended).
-- Users see strictly their own rows (user_id = auth.uid()); inactive rows never
-- satisfy active-membership checks in helpers, RPCs, or application auth guards.
DROP POLICY IF EXISTS memberships_own_read ON public.tenant_memberships;
CREATE POLICY memberships_own_read
  ON public.tenant_memberships
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

-- Tenant-scoped administrative directory visibility (SUPER_ADMIN & FINANCE_MANAGER
-- active in target tenant_id). Tightens non-admin enumeration while unblocking
-- multi-tenant administrators across all tenants they actively administer.
DROP POLICY IF EXISTS memberships_tenant_read ON public.tenant_memberships;
CREATE POLICY memberships_tenant_read
  ON public.tenant_memberships
  FOR SELECT
  TO authenticated
  USING (public.is_tenant_membership_reader(tenant_id));

-- Tenant-scoped Super Admin INSERT policy (canonical roles & statuses enforced)
DROP POLICY IF EXISTS memberships_super_admin_insert ON public.tenant_memberships;
CREATE POLICY memberships_super_admin_insert
  ON public.tenant_memberships
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_super_admin_in_tenant(tenant_id)
    AND role IN (
      'SUPER_ADMIN',
      'FINANCE_MANAGER',
      'FINANCE_STAFF',
      'FINANCE_VIEWER',
      'STAFF',
      'FACILITATOR',
      'STUDENT'
    )
    AND status IN ('active', 'invited', 'suspended')
  );

-- Tenant-scoped Super Admin UPDATE policy (paired with BEFORE UPDATE trigger guard)
DROP POLICY IF EXISTS memberships_super_admin_update ON public.tenant_memberships;
CREATE POLICY memberships_super_admin_update
  ON public.tenant_memberships
  FOR UPDATE
  TO authenticated
  USING (public.is_super_admin_in_tenant(tenant_id))
  WITH CHECK (
    public.is_super_admin_in_tenant(tenant_id)
    AND role IN (
      'SUPER_ADMIN',
      'FINANCE_MANAGER',
      'FINANCE_STAFF',
      'FINANCE_VIEWER',
      'STAFF',
      'FACILITATOR',
      'STUDENT'
    )
    AND status IN ('active', 'invited', 'suspended')
  );

-- ------------------------------------------------------------------------------
-- 3. Governance-Bypass Prevention Trigger (DEC-H10C-06)
--    Blocks direct REST UPDATE bypass of atomic Super Admin governance, prevents
--    tenant_id/user_id reassignment, enforces canonical role/status integrity,
--    and enforces serialized advisory-locked self-demotion & last-Super-Admin
--    protection across all UPDATE execution paths.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_tenant_membership_governance_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, auth
AS $$
DECLARE
  v_lock_key BIGINT;
  v_other_active_super_admins INT;
  v_jwt_uid UUID;
BEGIN
  -- 1. Prevent cross-tenant or cross-user identity reassignment on existing rows
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'MEMBERSHIP_IDENTITY_IMMUTABLE: tenant_id and user_id cannot be modified on existing tenant_memberships rows.'
      USING ERRCODE = 'P0009';
  END IF;

  -- 2. Enforce canonical 7-role and 3-status contract fail-closed
  IF NEW.role IS NULL OR NEW.role NOT IN (
    'SUPER_ADMIN',
    'FINANCE_MANAGER',
    'FINANCE_STAFF',
    'FINANCE_VIEWER',
    'STAFF',
    'FACILITATOR',
    'STUDENT'
  ) THEN
    RAISE EXCEPTION 'INVALID_ROLE: tenant_memberships.role must be one of the seven canonical database roles.'
      USING ERRCODE = 'P0007';
  END IF;

  IF NEW.status IS NULL OR NEW.status NOT IN ('active', 'invited', 'suspended') THEN
    RAISE EXCEPTION 'INVALID_STATUS: tenant_memberships.status must be active, invited, or suspended.'
      USING ERRCODE = 'P0007';
  END IF;

  -- 3. Protect active Super Admin demotion, suspension, or deactivation
  IF OLD.role = 'SUPER_ADMIN' AND OLD.status = 'active' THEN
    IF (NEW.role IS DISTINCT FROM 'SUPER_ADMIN') OR (NEW.status IS DISTINCT FROM 'active') THEN
      -- Because this trigger is SECURITY INVOKER, direct PostgREST UPDATE calls
      -- execute with CURRENT_USER = 'authenticated', whereas calls routed through
      -- public.demote_or_suspend_super_admin() (SECURITY DEFINER, owner postgres)
      -- execute with CURRENT_USER = 'postgres'. Block direct REST bypass fail-closed
      -- so atomic governance RPC & fail-closed audit logging cannot be circumvented.
      IF CURRENT_USER IN ('authenticated', 'anon') THEN
        RAISE EXCEPTION 'GOVERNANCE_RPC_REQUIRED: Demoting, suspending, or deactivating an active Super Admin must execute via public.demote_or_suspend_super_admin().'
          USING ERRCODE = 'P0010';
      END IF;

      v_jwt_uid := auth.uid();

      -- Serialize concurrent governance mutations using the exact tenant advisory lock key
      -- shared with public.demote_or_suspend_super_admin() (re-entrant within same txn).
      v_lock_key := ('x' || pg_catalog.substr(pg_catalog.md5('tenant_super_admin_governance:' || OLD.tenant_id::TEXT), 1, 16))::bit(64)::bigint;
      PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

      -- Self-demotion / self-suspension protection
      IF v_jwt_uid IS NOT NULL AND OLD.user_id = v_jwt_uid THEN
        RAISE EXCEPTION 'CANNOT_DEMOTE_SELF: Cannot demote, suspend, or revoke access for your own Super Admin account.'
          USING ERRCODE = 'P0002';
      END IF;

      -- Last active Super Admin invariant under serialized tenant lock
      SELECT pg_catalog.count(*)
      INTO v_other_active_super_admins
      FROM public.tenant_memberships tm
      WHERE tm.tenant_id = OLD.tenant_id
        AND tm.role = 'SUPER_ADMIN'
        AND tm.status = 'active'
        AND tm.id IS DISTINCT FROM OLD.id;

      IF v_other_active_super_admins < 1 THEN
        RAISE EXCEPTION 'CANNOT_REMOVE_LAST_SUPER_ADMIN: Operation rejected. Tenant % must maintain at least one active Super Admin.', OLD.tenant_id
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_tenant_membership_governance_guard() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_tenant_membership_governance_guard ON public.tenant_memberships;
CREATE TRIGGER trg_tenant_membership_governance_guard
  BEFORE UPDATE ON public.tenant_memberships
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_tenant_membership_governance_guard();

NOTIFY pgrst, 'reload schema';

COMMIT;
