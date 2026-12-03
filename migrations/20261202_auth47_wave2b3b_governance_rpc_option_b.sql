-- ==============================================================================
-- Clasptek Invoice System — Database Migration
-- CLASPTEK AUTH-47 — Wave 2B-3B / Wave 2B-3B.1 Option B: Hardened Governance RPC
-- Migration: 20261202_auth47_wave2b3b_governance_rpc_option_b.sql
-- Status: LOCAL REPOSITORY ONLY — UNAPPLIED PENDING AUTHORIZED REMOTE EXECUTION
-- Supersedes: migrations/20261102_atomic_last_super_admin.sql (historical; untouched)
--
-- Description:
--   Replaces public.demote_or_suspend_super_admin with a multi-tenant-safe,
--   membership-authoritative implementation aligned with Option B and Wave 2B-3B.1:
--   1. Mutates ONLY public.tenant_memberships and public.finance_audit_log
--      (zero writes to public.profiles; preserves 6-column global identity table).
--   2. SQL-1: Detects JWT role reliably via auth.role(), auth.jwt() ->> 'role',
--      and legacy request.jwt.claim.role fallback; rejects inconsistent or
--      malformed JWT contexts fail-closed; restricts direct maintenance bypass to
--      JWT-absent privileged database sessions only.
--   3. SQL-2: Enforces caller authentication and active SUPER_ADMIN actor
--      authorization BEFORE user-controlled target/action/role validation;
--      explicitly revokes EXECUTE from BOTH PUBLIC and anon on the 6-arg signature.
--   4. SQL-3: Validates all 7 canonical DB roles for 'change-role' and rejects
--      non-null p_new_role for 'suspend', 'deactivate', and 'revoke-access'.
--   5. SQL-4: Wraps DDL and ACL changes in BEGIN; ... COMMIT;, sets hardened
--      search_path = pg_catalog, public, auth, pg_temp with explicit schema
--      qualification, and generates collision-resistant UUID-based audit IDs
--      compatible with public.finance_audit_log.id (TEXT PRIMARY KEY).
--   6. Preserves 5-argument caller compatibility while supporting optional
--      trailing p_reason TEXT DEFAULT NULL, pg_advisory_xact_lock, FOR UPDATE,
--      self-demotion protection, last-Super-Admin protection, and atomic rollback.
-- ==============================================================================

BEGIN;

-- Drop prior 5-arg and 6-arg overloads atomically to guarantee zero signature ambiguity
DROP FUNCTION IF EXISTS public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID);
DROP FUNCTION IF EXISTS public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT);

CREATE OR REPLACE FUNCTION public.demote_or_suspend_super_admin(
  p_tenant_id UUID,
  p_user_id UUID,
  p_action TEXT,
  p_new_role TEXT DEFAULT NULL,
  p_actor_id UUID DEFAULT NULL,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
  v_jwt_uid UUID;
  v_jwt_claims_raw TEXT;
  v_jwt_role TEXT;
  v_is_service_caller BOOLEAN := FALSE;
  v_caller_id UUID;
  v_actor_role TEXT;
  v_active_super_admins INT;
  v_target_is_super_admin BOOLEAN := FALSE;
  v_target_current_status TEXT;
  v_target_current_role TEXT;
  v_resulting_role TEXT;
  v_resulting_status TEXT;
  v_audit_id TEXT;
  v_target_name TEXT;
  v_effective_reason TEXT;
  v_lock_key BIGINT;
BEGIN
  -- 1. Authentication & caller identity verification FIRST (SQL-1 & SQL-2)
  --    Runs before any target/action/role validation so unauthenticated callers
  --    cannot probe privileged function behavior.
  --    Uses Supabase's auth.uid(), auth.role(), and auth.jwt() ->> 'role' with
  --    legacy request.jwt.claim.role fallback; never relies on CURRENT_USER.
  v_jwt_uid := auth.uid();
  v_jwt_claims_raw := NULLIF(BTRIM(COALESCE(pg_catalog.current_setting('request.jwt.claims', true), '')), '');
  v_jwt_role := NULLIF(
    BTRIM(
      COALESCE(
        NULLIF(BTRIM(COALESCE(auth.role(), '')), ''),
        NULLIF(BTRIM(COALESCE(auth.jwt() ->> 'role', '')), ''),
        NULLIF(BTRIM(COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '')), ''),
        ''
      )
    ),
    ''
  );

  -- Service-role execution is recognized ONLY when there is no user subject (v_jwt_uid IS NULL)
  -- AND either PostgREST verified a 'service_role' JWT OR this is a direct JWT-absent privileged DB session.
  v_is_service_caller := (
    v_jwt_uid IS NULL
    AND (
      v_jwt_role = 'service_role'
      OR (
        v_jwt_role IS NULL
        AND v_jwt_claims_raw IS NULL
        AND SESSION_USER IN ('postgres', 'service_role', 'supabase_admin')
      )
    )
  );

  IF v_is_service_caller THEN
    -- Require explicit actor attribution; never fall back to p_user_id
    IF p_actor_id IS NULL THEN
      RAISE EXCEPTION 'ACTOR_REQUIRED: Service-role governance calls must supply an explicit p_actor_id.'
        USING ERRCODE = 'P0003';
    END IF;
    v_caller_id := p_actor_id;
  ELSIF v_jwt_uid IS NOT NULL THEN
    -- Reject inconsistent JWT states (e.g., user subject combined with anon/service_role/missing role)
    IF v_jwt_role IS DISTINCT FROM 'authenticated' THEN
      RAISE EXCEPTION 'UNAUTHENTICATED: Inconsistent or unrecognized authenticated JWT role context.'
        USING ERRCODE = 'P0003';
    END IF;
    v_caller_id := v_jwt_uid;
    IF p_actor_id IS NOT NULL AND p_actor_id != v_caller_id THEN
      RAISE EXCEPTION 'FORGED_ACTOR_IDENTITY: Client actor ID does not match authenticated session identity.'
        USING ERRCODE = 'P0005';
    END IF;
  ELSE
    RAISE EXCEPTION 'UNAUTHENTICATED: Caller must be an authenticated Supabase user.'
      USING ERRCODE = 'P0003';
  END IF;

  -- 2. Required tenant context, tenant-scoped advisory lock, and actor authorization (SQL-2)
  --    Actor active SUPER_ADMIN authorization in p_tenant_id is verified BEFORE
  --    target, action, or role parameter validation.
  IF p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT: p_tenant_id is required.'
      USING ERRCODE = 'P0007';
  END IF;

  -- 64-bit collision-resistant advisory lock key derived from tenant UUID namespace (DEF-C219-01)
  v_lock_key := ('x' || pg_catalog.substr(pg_catalog.md5('tenant_super_admin_governance:' || p_tenant_id::TEXT), 1, 16))::bit(64)::bigint;
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  -- Authoritatively verify caller holds active SUPER_ADMIN membership in p_tenant_id under lock.
  -- Derives v_actor_role directly from public.tenant_memberships (never hardcoded).
  SELECT role
  INTO v_actor_role
  FROM public.tenant_memberships
  WHERE tenant_id = p_tenant_id
    AND user_id = v_caller_id
    AND status = 'active';

  IF v_actor_role IS NULL OR v_actor_role != 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Caller % is not an active Super Admin in tenant %.', v_caller_id, p_tenant_id
      USING ERRCODE = 'P0004';
  END IF;

  -- 3. Authorized parameter validation (SQL-3)
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT: p_user_id is required.'
      USING ERRCODE = 'P0007';
  END IF;

  IF p_action IS NULL OR p_action NOT IN ('change-role', 'suspend', 'deactivate', 'revoke-access') THEN
    RAISE EXCEPTION 'UNSUPPORTED_ACTION: Action % is not supported by demote_or_suspend_super_admin.', COALESCE(p_action, '<null>')
      USING ERRCODE = 'P0008';
  END IF;

  IF p_action = 'change-role' THEN
    IF p_new_role IS NULL OR p_new_role NOT IN (
      'SUPER_ADMIN',
      'FINANCE_MANAGER',
      'FINANCE_STAFF',
      'FINANCE_VIEWER',
      'STAFF',
      'FACILITATOR',
      'STUDENT'
    ) THEN
      RAISE EXCEPTION 'INVALID_ROLE: p_new_role must be one of the seven canonical database roles.'
        USING ERRCODE = 'P0007';
    END IF;
  ELSE
    -- SQL-3: Reject contradictory non-null p_new_role for suspend / deactivate / revoke-access
    IF p_new_role IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_ARGUMENT: p_new_role must be null for action %.', p_action
        USING ERRCODE = 'P0007';
    END IF;
  END IF;

  -- 4. Count active Super Admins under serialized tenant lock (DEF-C219-01)
  SELECT pg_catalog.count(*)
  INTO v_active_super_admins
  FROM public.tenant_memberships
  WHERE tenant_id = p_tenant_id
    AND role = 'SUPER_ADMIN'
    AND status = 'active';

  -- 5. Lock and inspect target user membership within p_tenant_id (tenant-isolated)
  SELECT role, status
  INTO v_target_current_role, v_target_current_status
  FROM public.tenant_memberships
  WHERE tenant_id = p_tenant_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'USER_NOT_FOUND: User % is not a member of tenant %.', p_user_id, p_tenant_id
      USING ERRCODE = 'P0006';
  END IF;

  v_target_is_super_admin := (v_target_current_role = 'SUPER_ADMIN' AND v_target_current_status = 'active');

  -- 6. Self-demotion / self-suspension / self-revocation protection
  IF p_user_id = v_caller_id THEN
    IF (p_action = 'change-role' AND p_new_role != 'SUPER_ADMIN')
       OR (p_action IN ('suspend', 'deactivate', 'revoke-access')) THEN
      RAISE EXCEPTION 'CANNOT_DEMOTE_SELF: Cannot demote, suspend, or revoke access for your own Super Admin account.'
        USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- 7. Last active Super Admin protection invariant (serialized by advisory lock)
  IF v_target_is_super_admin THEN
    IF (p_action = 'change-role' AND p_new_role != 'SUPER_ADMIN')
       OR (p_action IN ('suspend', 'deactivate', 'revoke-access')) THEN
      IF v_active_super_admins <= 1 THEN
        RAISE EXCEPTION 'CANNOT_REMOVE_LAST_SUPER_ADMIN: Operation rejected. Tenant % must maintain at least one active Super Admin.', p_tenant_id
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  -- 8. Execute atomic membership-only mutation (ZERO writes to public.profiles)
  IF p_action = 'change-role' THEN
    UPDATE public.tenant_memberships
    SET role = p_new_role,
        updated_at = pg_catalog.now()
    WHERE tenant_id = p_tenant_id
      AND user_id = p_user_id;

    v_resulting_role := p_new_role;
    v_resulting_status := v_target_current_status;
  ELSE
    -- suspend / deactivate / revoke-access: tenant-scoped portal suspension only (DEF-C219-06)
    UPDATE public.tenant_memberships
    SET status = 'suspended',
        updated_at = pg_catalog.now()
    WHERE tenant_id = p_tenant_id
      AND user_id = p_user_id;

    v_resulting_role := v_target_current_role;
    v_resulting_status := 'suspended';
  END IF;

  -- 9. Atomic fail-closed audit log write (any error rolls back the entire transaction)
  --    SQL-4: Collision-resistant UUID-based TEXT identifier matching finance_audit_log.id (TEXT PRIMARY KEY)
  SELECT full_name INTO v_target_name FROM public.profiles WHERE id = p_user_id;
  v_audit_id := 'aud_' || pg_catalog.gen_random_uuid()::TEXT;
  v_effective_reason := COALESCE(
    NULLIF(pg_catalog.left(BTRIM(p_reason), 500), ''),
    'Atomic Super Admin governance operation (' || p_action || ') with serialized tenant advisory lock'
  );

  INSERT INTO public.finance_audit_log (
    id,
    tenant_id,
    action,
    entity_type,
    entity_id,
    entity_name,
    actor_id,
    actor_role,
    reason,
    source,
    old_state,
    new_state,
    created_at
  ) VALUES (
    v_audit_id,
    p_tenant_id,
    CASE
      WHEN p_action = 'change-role' THEN 'CHANGE_USER_ROLE'
      WHEN p_action = 'revoke-access' THEN 'REVOKE_USER_ACCESS'
      ELSE 'SUSPEND_USER'
    END,
    'user',
    p_user_id::TEXT,
    COALESCE(NULLIF(BTRIM(v_target_name), ''), p_user_id::TEXT),
    v_caller_id,
    v_actor_role,
    v_effective_reason,
    'people_and_access',
    pg_catalog.jsonb_build_object(
      'role', v_target_current_role,
      'status', v_target_current_status
    ),
    pg_catalog.jsonb_build_object(
      'action', p_action,
      'role', v_resulting_role,
      'status', v_resulting_status,
      'newRole', CASE WHEN p_action = 'change-role' THEN p_new_role ELSE NULL END
    ),
    pg_catalog.now()
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', TRUE,
    'action', p_action,
    'userId', p_user_id,
    'tenantId', p_tenant_id,
    'role', v_resulting_role,
    'status', v_resulting_status,
    'auditId', v_audit_id,
    'remainingActiveSuperAdmins',
      CASE
        WHEN v_target_is_super_admin AND (
          (p_action = 'change-role' AND p_new_role != 'SUPER_ADMIN')
          OR p_action IN ('suspend', 'deactivate', 'revoke-access')
        ) THEN v_active_super_admins - 1
        ELSE v_active_super_admins
      END
  );
END;
$$;

-- 10. Strict privilege grants on exact 6-argument signature (SQL-2 & DEF-C219-02)
REVOKE ALL ON FUNCTION public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT) FROM anon;
GRANT EXECUTE ON FUNCTION public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.demote_or_suspend_super_admin(UUID, UUID, TEXT, TEXT, UUID, TEXT) TO service_role;

COMMIT;
