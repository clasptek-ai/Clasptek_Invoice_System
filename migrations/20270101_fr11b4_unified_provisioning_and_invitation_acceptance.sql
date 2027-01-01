-- =============================================================================
-- CLASPTEK AUTH-47 — FR-11B.4 Forward-Only Migration
-- File: migrations/20270101_fr11b4_unified_provisioning_and_invitation_acceptance.sql
-- Status: LOCAL REPOSITORY ONLY — NOT APPLIED ON HOSTED STAGING OR PRODUCTION
--
-- Prerequisites:
--   - migrations/20261220_fr04b_atomic_programme_and_durable_invitation_controls.sql
--
-- Security Architecture:
--   1. Minimal postgres-owned helper public._gov_auth_user_state(UUID) returning
--      only boolean lifecycle flags (never passwords, hashes, tokens, or emails).
--   2. Cryptographically hashed, single-use, expiring, tenant/membership-bound
--      public.invitation_acceptance_tokens (RPC-only; zero direct table grants).
--   3. Self-service RPC public.accept_invitation_and_activate_with_audit(...)
--      strictly scoped to caller's own confirmed, unbanned, undeleted account
--      with valid durable invitation proof and role-aware linkage (STUDENT exempt
--      from personnel requirement).
--   4. Hardened public.activate_provisioned_user_with_audit(...) preserving
--      Super Admin-only authorization while enforcing email confirmation,
--      unbanned/undeleted status, mandatory reason, role-aware linkage, and
--      revocation of superseded invitation tokens at the database boundary.
--   5. Reserved audit action guard extended with INVITATION_ACCEPTED_ACTIVATED.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Ensure temporary CREATE for non-superuser OWNER TO transfer inside this txn only
GRANT CREATE ON SCHEMA public TO clasptek_governance_definer;

-- =============================================================================
-- COMPONENT 1 — MINIMAL AUTH IDENTITY STATE HELPER (NO SECRETS / NO EMAILS)
-- =============================================================================

CREATE OR REPLACE FUNCTION public._gov_auth_user_state(p_user_id UUID)
RETURNS TABLE (
  user_id UUID,
  email_confirmed BOOLEAN,
  is_banned BOOLEAN,
  is_deleted BOOLEAN,
  invited_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, auth
AS $$
  SELECT
    u.id,
    (u.email_confirmed_at IS NOT NULL),
    (u.banned_until IS NOT NULL AND u.banned_until > pg_catalog.now()),
    (u.deleted_at IS NOT NULL),
    u.invited_at
  FROM auth.users u
  WHERE u.id = p_user_id;
$$;

REVOKE ALL ON FUNCTION public._gov_auth_user_state(UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._gov_auth_user_state(UUID)
  TO clasptek_governance_definer;

-- =============================================================================
-- COMPONENT 2 — EXTEND RESERVED AUDIT ACTION GUARD
-- =============================================================================

CREATE OR REPLACE FUNCTION public.enforce_reserved_audit_actions()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, auth
AS $$
BEGIN
  IF CURRENT_USER IN ('authenticated', 'anon', 'service_role') THEN
    IF NEW.action IN (
      'PROGRAMME_CREATED',
      'INVITATION_RESENT',
      'INVITATION_DISPATCH_FAILED',
      'INVITATION_DISPATCH_UNCERTAIN',
      'PROVISION_USER',
      'INVITATION_ACCEPTED_ACTIVATED'
    ) THEN
      RAISE EXCEPTION 'RESERVED_AUDIT_ACTION: Audit action "%" may only be written by its authorized transactional server RPC.', NEW.action
        USING ERRCODE = 'P0013';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_reserved_audit_actions()
  FROM PUBLIC, anon, authenticated, service_role;

-- =============================================================================
-- COMPONENT 3 — DURABLE HASHED INVITATION ACCEPTANCE TOKENS (RPC-ONLY)
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.invitation_acceptance_tokens (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE RESTRICT,
  membership_id UUID NOT NULL REFERENCES public.tenant_memberships(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  operation_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CONSUMED', 'REVOKED', 'SUPERSEDED')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_inv_accept_tokens_tenant_user_status
  ON public.invitation_acceptance_tokens (tenant_id, user_id, status);

CREATE INDEX IF NOT EXISTS idx_inv_accept_tokens_membership
  ON public.invitation_acceptance_tokens (membership_id);

ALTER TABLE public.invitation_acceptance_tokens ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.invitation_acceptance_tokens
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.invitation_acceptance_tokens
  TO clasptek_governance_definer;

DROP POLICY IF EXISTS inv_accept_tokens_definer_select ON public.invitation_acceptance_tokens;
CREATE POLICY inv_accept_tokens_definer_select
  ON public.invitation_acceptance_tokens
  FOR SELECT
  TO clasptek_governance_definer
  USING (
    public._gov_auth_role() = 'service_role'
    OR user_id = public._gov_auth_uid()
    OR public.is_super_admin_in_tenant(tenant_id)
  );

DROP POLICY IF EXISTS inv_accept_tokens_definer_insert ON public.invitation_acceptance_tokens;
CREATE POLICY inv_accept_tokens_definer_insert
  ON public.invitation_acceptance_tokens
  FOR INSERT
  TO clasptek_governance_definer
  WITH CHECK (
    public._gov_auth_role() = 'service_role'
    AND status = 'ACTIVE'
  );

DROP POLICY IF EXISTS inv_accept_tokens_definer_update ON public.invitation_acceptance_tokens;
CREATE POLICY inv_accept_tokens_definer_update
  ON public.invitation_acceptance_tokens
  FOR UPDATE
  TO clasptek_governance_definer
  USING (
    public._gov_auth_role() = 'service_role'
    OR user_id = public._gov_auth_uid()
    OR public.is_super_admin_in_tenant(tenant_id)
  )
  WITH CHECK (
    status IN ('CONSUMED', 'REVOKED', 'SUPERSEDED')
  );

-- Defense-in-depth trigger preventing direct caller mutation & terminal state revert
CREATE OR REPLACE FUNCTION public.enforce_invitation_acceptance_token_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF CURRENT_USER IN ('authenticated', 'anon', 'service_role') THEN
    RAISE EXCEPTION 'DIRECT_ACCESS_DENIED: invitation_acceptance_tokens may only be mutated by authorized RPCs.'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.status IN ('CONSUMED', 'REVOKED', 'SUPERSEDED') AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'TOKEN_TERMINAL_STATE: Terminal invitation token status "%" cannot be modified.', OLD.status
        USING ERRCODE = 'P0017';
    END IF;
    IF NEW.token_hash IS DISTINCT FROM OLD.token_hash
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.membership_id IS DISTINCT FROM OLD.membership_id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'TOKEN_IMMUTABLE_BINDING: Invitation token binding fields are immutable.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_invitation_acceptance_token_guard()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_invitation_acceptance_tokens_guard ON public.invitation_acceptance_tokens;
CREATE TRIGGER trg_invitation_acceptance_tokens_guard
  BEFORE INSERT OR UPDATE ON public.invitation_acceptance_tokens
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_invitation_acceptance_token_guard();

-- =============================================================================
-- COMPONENT 4 — NARROW DEFINER RLS POLICIES FOR SELF-SERVICE ACCEPTANCE
-- =============================================================================

DROP POLICY IF EXISTS memberships_governance_definer_select ON public.tenant_memberships;
CREATE POLICY memberships_governance_definer_select
  ON public.tenant_memberships
  FOR SELECT
  TO clasptek_governance_definer
  USING (
    public.is_super_admin_in_tenant(tenant_id)
    OR public._gov_auth_role() = 'service_role'
    OR user_id = public._gov_auth_uid()
  );

DROP POLICY IF EXISTS memberships_governance_definer_update_invited ON public.tenant_memberships;
CREATE POLICY memberships_governance_definer_update_invited
  ON public.tenant_memberships
  FOR UPDATE
  TO clasptek_governance_definer
  USING (
    status = 'invited'
    AND (
      public.is_super_admin_in_tenant(tenant_id)
      OR user_id = public._gov_auth_uid()
    )
  )
  WITH CHECK (
    status = 'active'
    AND (
      public.is_super_admin_in_tenant(tenant_id)
      OR user_id = public._gov_auth_uid()
    )
  );

DROP POLICY IF EXISTS personnel_governance_definer_select ON public.personnel;
CREATE POLICY personnel_governance_definer_select
  ON public.personnel
  FOR SELECT
  TO clasptek_governance_definer
  USING (
    public.is_super_admin_in_tenant(tenant_id)
    OR user_id = public._gov_auth_uid()
  );

DROP POLICY IF EXISTS audit_log_governance_definer_insert ON public.finance_audit_log;
CREATE POLICY audit_log_governance_definer_insert
  ON public.finance_audit_log
  FOR INSERT
  TO clasptek_governance_definer
  WITH CHECK (
    (
      actor_id = public._gov_auth_uid()
      AND public.is_super_admin_in_tenant(tenant_id)
    )
    OR (
      actor_id = public._gov_auth_uid()
      AND action = 'INVITATION_ACCEPTED_ACTIVATED'
    )
    OR (
      public._gov_auth_role() = 'service_role'
      AND actor_id IS NOT NULL
      AND action IN (
        'INVITATION_RESENT',
        'INVITATION_DISPATCH_FAILED',
        'INVITATION_DISPATCH_UNCERTAIN'
      )
    )
  );

-- =============================================================================
-- COMPONENT 5 — RPC: ISSUE HASHED INVITATION ACCEPTANCE TOKEN (SERVICE_ROLE ONLY)
-- =============================================================================

CREATE OR REPLACE FUNCTION public.issue_invitation_acceptance_token(
  p_tenant_id UUID,
  p_user_id UUID,
  p_operation_id TEXT,
  p_token_hash TEXT,
  p_expires_at TIMESTAMPTZ,
  p_created_by UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
DECLARE
  v_mem public.tenant_memberships%ROWTYPE;
  v_token_id UUID;
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_hash TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_token_hash, '')));
  v_op TEXT := pg_catalog.btrim(COALESCE(p_operation_id, ''));
BEGIN
  IF public._gov_auth_role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'FORBIDDEN: Only server service_role may issue invitation acceptance tokens.'
      USING ERRCODE = '42501';
  END IF;

  IF p_tenant_id IS NULL OR p_user_id IS NULL OR v_op = '' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: tenant_id, user_id, and operation_id are required.'
      USING ERRCODE = '22023';
  END IF;

  IF v_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: token_hash must be a lowercase 64-character SHA-256 hex digest.'
      USING ERRCODE = '22023';
  END IF;

  IF p_expires_at IS NULL OR p_expires_at <= v_now THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: expires_at must be in the future.'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
  INTO v_mem
  FROM public.tenant_memberships tm
  WHERE tm.tenant_id = p_tenant_id
    AND tm.user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEMBERSHIP_NOT_FOUND: Invited membership not found for tenant and user.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_mem.status <> 'invited' THEN
    RAISE EXCEPTION 'INVALID_PROVISION_STATE: Invitation tokens can only be issued for invited memberships (current: %).', v_mem.status
      USING ERRCODE = 'P0009';
  END IF;

  -- Supersede any prior ACTIVE token for the same (tenant_id, user_id)
  UPDATE public.invitation_acceptance_tokens
  SET status = 'SUPERSEDED',
      revoked_at = v_now
  WHERE tenant_id = p_tenant_id
    AND user_id = p_user_id
    AND status = 'ACTIVE';

  INSERT INTO public.invitation_acceptance_tokens (
    tenant_id,
    membership_id,
    user_id,
    operation_id,
    token_hash,
    status,
    expires_at,
    created_by,
    created_at
  ) VALUES (
    p_tenant_id,
    v_mem.id,
    p_user_id,
    v_op,
    v_hash,
    'ACTIVE',
    p_expires_at,
    p_created_by,
    v_now
  )
  RETURNING id INTO v_token_id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'token_id', v_token_id,
    'membership_id', v_mem.id,
    'expires_at', p_expires_at
  );
END;
$$;

ALTER FUNCTION public.issue_invitation_acceptance_token(
  UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, UUID
) OWNER TO clasptek_governance_definer;

REVOKE ALL ON FUNCTION public.issue_invitation_acceptance_token(
  UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, UUID
) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.issue_invitation_acceptance_token(
  UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, UUID
) TO service_role;

-- =============================================================================
-- COMPONENT 6 — RPC: SELF-SERVICE INVITATION ACCEPTANCE & ATOMIC ACTIVATION
-- =============================================================================

CREATE OR REPLACE FUNCTION public.accept_invitation_and_activate_with_audit(
  p_tenant_id UUID,
  p_token_hash TEXT,
  p_audit_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
DECLARE
  v_actor_id UUID;
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_hash TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_token_hash, '')));
  v_aud_id TEXT := pg_catalog.btrim(COALESCE(p_audit_id, ''));
  v_auth RECORD;
  v_tok public.invitation_acceptance_tokens%ROWTYPE;
  v_mem public.tenant_memberships%ROWTYPE;
  v_pers public.personnel%ROWTYPE;
  v_entity_type TEXT := 'membership';
  v_entity_id TEXT;
  v_entity_name TEXT;
BEGIN
  v_actor_id := public._gov_auth_uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '28000';
  END IF;

  IF p_tenant_id IS NULL OR v_hash !~ '^[0-9a-f]{64}$' OR v_aud_id = '' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: tenant_id, valid SHA-256 token_hash, and audit_id are required.'
      USING ERRCODE = '22023';
  END IF;

  -- Verify authoritative Auth identity state
  SELECT * INTO v_auth FROM public._gov_auth_user_state(v_actor_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'AUTH_IDENTITY_NOT_FOUND: Authenticated user identity not found.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_auth.is_deleted THEN
    RAISE EXCEPTION 'AUTH_USER_DELETED: Deleted accounts cannot accept invitations.'
      USING ERRCODE = '42501';
  END IF;

  IF v_auth.is_banned THEN
    RAISE EXCEPTION 'AUTH_USER_BANNED: Banned accounts cannot accept invitations.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT v_auth.email_confirmed THEN
    RAISE EXCEPTION 'EMAIL_NOT_CONFIRMED: Email confirmation is required before accepting an invitation.'
      USING ERRCODE = 'P0014';
  END IF;

  -- Lock & validate exact durable invitation acceptance token
  SELECT *
  INTO v_tok
  FROM public.invitation_acceptance_tokens t
  WHERE t.token_hash = v_hash
    AND t.tenant_id = p_tenant_id
    AND t.user_id = v_actor_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVITATION_PROOF_INVALID: Invitation proof is invalid for this account and organization.'
      USING ERRCODE = 'P0015';
  END IF;

  IF v_tok.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'INVITATION_PROOF_UNAVAILABLE: Invitation proof has already been %.', pg_catalog.lower(v_tok.status)
      USING ERRCODE = 'P0017';
  END IF;

  IF v_tok.expires_at <= v_now THEN
    RAISE EXCEPTION 'INVITATION_PROOF_EXPIRED: Invitation proof has expired.'
      USING ERRCODE = 'P0016';
  END IF;

  -- Select first under SELECT RLS so suspended/active rows raise explicit P0009
  -- instead of being hidden by the strict UPDATE (status = 'invited') USING clause.
  SELECT *
  INTO v_mem
  FROM public.tenant_memberships tm
  WHERE tm.id = v_tok.membership_id
    AND tm.tenant_id = p_tenant_id
    AND tm.user_id = v_actor_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEMBERSHIP_NOT_FOUND: Invited membership not found for this organization.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_mem.status <> 'invited' THEN
    RAISE EXCEPTION 'INVALID_PROVISION_STATE: Only invited memberships may be activated via invitation acceptance (current: %).', v_mem.status
      USING ERRCODE = 'P0009';
  END IF;

  -- Re-lock strictly while status = 'invited'
  SELECT *
  INTO v_mem
  FROM public.tenant_memberships tm
  WHERE tm.id = v_mem.id
    AND tm.status = 'invited'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_PROVISION_STATE: Membership state changed concurrently before activation.'
      USING ERRCODE = 'P0009';
  END IF;

  -- Role-aware linkage check: STUDENT does NOT require a personnel record
  v_entity_id := v_mem.id::TEXT;
  v_entity_name := v_mem.role;

  IF v_mem.role <> 'STUDENT' THEN
    SELECT *
    INTO v_pers
    FROM public.personnel p
    WHERE p.tenant_id = p_tenant_id
      AND p.user_id = v_actor_id
    LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PERSONNEL_LINK_MISSING: Linked personnel record is required for role %.', v_mem.role
        USING ERRCODE = 'P0002';
    END IF;

    IF v_pers.employment_status IN ('deactivated', 'terminated', 'suspended') THEN
      RAISE EXCEPTION 'PERSONNEL_INACTIVE: Inactive personnel records cannot be activated (status: %).', v_pers.employment_status
        USING ERRCODE = 'P0009';
    END IF;

    v_entity_type := 'personnel';
    v_entity_id := v_pers.id;
    v_entity_name := v_pers.full_name;
  END IF;

  -- Atomic Step 1: Mandatory reserved audit record (no raw token or hash stored)
  INSERT INTO public.finance_audit_log (
    id,
    tenant_id,
    action,
    entity_type,
    entity_id,
    entity_name,
    old_state,
    new_state,
    reason,
    actor_id,
    actor_role,
    source,
    created_at
  ) VALUES (
    v_aud_id,
    p_tenant_id,
    'INVITATION_ACCEPTED_ACTIVATED',
    v_entity_type,
    v_entity_id,
    v_entity_name,
    pg_catalog.jsonb_build_object('status', 'invited', 'role', v_mem.role),
    pg_catalog.jsonb_build_object(
      'status', 'active',
      'role', v_mem.role,
      'membershipId', v_mem.id,
      'operationId', v_tok.operation_id
    ),
    'User accepted verified invitation and activated membership.',
    v_actor_id,
    v_mem.role,
    'invitation_acceptance',
    v_now
  );

  -- Atomic Step 2: Single-use token consumption
  UPDATE public.invitation_acceptance_tokens
  SET status = 'CONSUMED',
      consumed_at = v_now
  WHERE id = v_tok.id
    AND status = 'ACTIVE';

  -- Atomic Step 3: Activate membership strictly from 'invited' -> 'active'
  UPDATE public.tenant_memberships
  SET status = 'active',
      updated_at = v_now
  WHERE id = v_mem.id
    AND status = 'invited';

  RETURN pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'user_id', v_actor_id,
    'tenant_id', p_tenant_id,
    'membership_id', v_mem.id,
    'role', v_mem.role,
    'status', 'active',
    'audit_log_id', v_aud_id
  );
END;
$$;

ALTER FUNCTION public.accept_invitation_and_activate_with_audit(
  UUID, TEXT, TEXT
) OWNER TO clasptek_governance_definer;

REVOKE ALL ON FUNCTION public.accept_invitation_and_activate_with_audit(
  UUID, TEXT, TEXT
) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.accept_invitation_and_activate_with_audit(
  UUID, TEXT, TEXT
) TO authenticated;

-- =============================================================================
-- COMPONENT 7 — HARDEN EXISTING SUPER ADMIN ACTIVATION RPC (DB BOUNDARY)
-- Preserves Super Admin-only authorization; adds email_confirmed, banned/deleted
-- checks, mandatory reason, role-aware STUDENT exemption, and revokes any
-- outstanding ACTIVE invitation tokens atomically.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.activate_provisioned_user_with_audit(
  p_tenant_id UUID,
  p_target_user_id UUID,
  p_personnel_id TEXT,
  p_audit_id TEXT,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
DECLARE
  v_actor_id UUID;
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_mem public.tenant_memberships%ROWTYPE;
  v_pers public.personnel%ROWTYPE;
  v_auth RECORD;
  v_aud_id TEXT := pg_catalog.btrim(COALESCE(p_audit_id, ''));
  v_reason TEXT := pg_catalog.btrim(COALESCE(p_reason, ''));
  v_pers_id TEXT := pg_catalog.btrim(COALESCE(p_personnel_id, ''));
  v_entity_type TEXT := 'membership';
  v_entity_id TEXT;
  v_entity_name TEXT;
  v_new_state JSONB;
BEGIN
  v_actor_id := public._gov_auth_uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '28000';
  END IF;

  IF p_tenant_id IS NULL OR NOT public.is_super_admin_in_tenant(p_tenant_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: Only an active Super Admin in the target organization can activate provisioned accounts.'
      USING ERRCODE = '42501';
  END IF;

  IF p_target_user_id IS NULL OR v_aud_id = '' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Target user and audit ID are required.'
      USING ERRCODE = '22023';
  END IF;

  IF v_reason = '' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: An explicit administrative activation reason is required.'
      USING ERRCODE = '22023';
  END IF;

  -- Authoritative target Auth identity check at DB boundary
  SELECT * INTO v_auth FROM public._gov_auth_user_state(p_target_user_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'AUTH_IDENTITY_NOT_FOUND: Target user identity not found.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_auth.is_deleted THEN
    RAISE EXCEPTION 'AUTH_USER_DELETED: Deleted accounts cannot be activated.'
      USING ERRCODE = '42501';
  END IF;

  IF v_auth.is_banned THEN
    RAISE EXCEPTION 'AUTH_USER_BANNED: Banned accounts cannot be activated.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT v_auth.email_confirmed THEN
    RAISE EXCEPTION 'EMAIL_NOT_CONFIRMED: Target email must be confirmed before administrative activation.'
      USING ERRCODE = 'P0014';
  END IF;

  -- Select first under SELECT RLS so already-active rows raise explicit P0009
  SELECT *
  INTO v_mem
  FROM public.tenant_memberships tm
  WHERE tm.tenant_id = p_tenant_id
    AND tm.user_id = p_target_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEMBERSHIP_NOT_FOUND: Provisioned membership not found in target organization.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_mem.status <> 'invited' THEN
    RAISE EXCEPTION 'INVALID_PROVISION_STATE: Only unactivated invited memberships may be activated by provisioning (current: %).', v_mem.status
      USING ERRCODE = 'P0009';
  END IF;

  -- Re-lock strictly while status = 'invited'
  SELECT *
  INTO v_mem
  FROM public.tenant_memberships tm
  WHERE tm.id = v_mem.id
    AND tm.status = 'invited'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_PROVISION_STATE: Membership state changed concurrently before activation.'
      USING ERRCODE = 'P0009';
  END IF;

  -- Role-aware linkage: STUDENT does NOT require a personnel record
  v_entity_id := v_mem.id::TEXT;
  v_entity_name := v_mem.role;
  v_new_state := pg_catalog.jsonb_build_object(
    'status', 'active',
    'role', v_mem.role,
    'membershipId', v_mem.id
  );

  IF v_mem.role <> 'STUDENT' THEN
    IF v_pers_id = '' THEN
      RAISE EXCEPTION 'PERSONNEL_LINK_MISSING: Personnel ID is required for role %.', v_mem.role
        USING ERRCODE = '22023';
    END IF;

    SELECT *
    INTO v_pers
    FROM public.personnel p
    WHERE p.id = v_pers_id
      AND p.tenant_id = p_tenant_id
      AND p.user_id = p_target_user_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PERSONNEL_LINK_MISSING: Linked personnel record not found in target organization.'
        USING ERRCODE = 'P0002';
    END IF;

    IF v_pers.employment_status IN ('deactivated', 'terminated', 'suspended') THEN
      RAISE EXCEPTION 'PERSONNEL_INACTIVE: Inactive personnel records cannot be activated (status: %).', v_pers.employment_status
        USING ERRCODE = 'P0009';
    END IF;

    v_entity_type := 'personnel';
    v_entity_id := v_pers.id;
    v_entity_name := v_pers.full_name;
    v_new_state := v_new_state || pg_catalog.jsonb_build_object('employeeId', v_pers.employee_id);
  END IF;

  -- Atomic Step 1: Mandatory reserved PROVISION_USER audit record
  INSERT INTO public.finance_audit_log (
    id,
    tenant_id,
    action,
    entity_type,
    entity_id,
    entity_name,
    old_state,
    new_state,
    reason,
    actor_id,
    actor_role,
    source,
    created_at
  ) VALUES (
    v_aud_id,
    p_tenant_id,
    'PROVISION_USER',
    v_entity_type,
    v_entity_id,
    v_entity_name,
    pg_catalog.jsonb_build_object('status', 'invited', 'role', v_mem.role),
    v_new_state,
    v_reason,
    v_actor_id,
    'Super Admin',
    'people_and_access',
    v_now
  );

  -- Atomic Step 2: Revoke any outstanding ACTIVE invitation tokens for this membership
  UPDATE public.invitation_acceptance_tokens
  SET status = 'REVOKED',
      revoked_at = v_now
  WHERE tenant_id = p_tenant_id
    AND user_id = p_target_user_id
    AND status = 'ACTIVE';

  -- Atomic Step 3: Transition membership strictly from 'invited' -> 'active'
  UPDATE public.tenant_memberships
  SET status = 'active',
      updated_at = v_now
  WHERE id = v_mem.id
    AND status = 'invited';

  RETURN pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'user_id', p_target_user_id,
    'personnel_id', CASE WHEN v_mem.role = 'STUDENT' THEN NULL ELSE v_pers.id END,
    'tenant_id', p_tenant_id,
    'role', v_mem.role,
    'status', 'active',
    'audit_log_id', v_aud_id
  );
END;
$$;

ALTER FUNCTION public.activate_provisioned_user_with_audit(
  UUID, UUID, TEXT, TEXT, TEXT
) OWNER TO clasptek_governance_definer;

REVOKE ALL ON FUNCTION public.activate_provisioned_user_with_audit(
  UUID, UUID, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.activate_provisioned_user_with_audit(
  UUID, UUID, TEXT, TEXT, TEXT
) TO authenticated;

-- Immediately revoke temporary schema CREATE privilege before COMMIT
REVOKE CREATE ON SCHEMA public FROM clasptek_governance_definer;

NOTIFY pgrst, 'reload schema';

COMMIT;
