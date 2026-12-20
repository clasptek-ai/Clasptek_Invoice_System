-- =============================================================================
-- CLASPTEK AUTH-47 — FR-04B / FR-06B Hardened Forward Security Migration
-- File: migrations/20261220_fr04b_atomic_programme_and_durable_invitation_controls.sql
-- Status: LOCAL REPOSITORY ONLY — UNAPPLIED ON HOSTED STAGING OR PRODUCTION
--         (Pending separate operator migration execution authorization)
--
-- Prerequisites (Verified Applied on Staging dwhjoiebzwnjdpcvcwvs):
--   1. migrations/20261130_mrec_recording_security_hardening.sql (catalog-verified)
--   2. migrations/20261202_auth47_wave2b3b_governance_rpc_option_b.sql
--   3. migrations/20261203_auth47_wave2b3h_m1_core_acl_and_audit_truncate_hardening.sql
--   4. migrations/20261207_auth47_wave2b3h_fk1_meetings_referential_integrity_restrict.sql
--   5. migrations/20261207_auth47_wave2b3h_fk2_composite_referential_integrity.sql
--   6. migrations/20261206_auth47_wave2b3h_h10c_multitenant_membership_and_governance_guard.sql
--
-- Security Architecture (D-05-SD, D-05-MT, D-05-PRV, D-05-AUD):
--   1. Dedicated NOLOGIN, NOINHERIT, NOBYPASSRLS, NOSUPERUSER owner role:
--      clasptek_governance_definer — granted strictly the minimal object ACLs
--      and explicit row-scoped RLS policies required by the 4 controlled RPCs
--      (zero DELETE/TRUNCATE, zero SELECT on public.finance_audit_log, zero
--      BYPASSRLS, zero superuser).
--   2. Direct-write bypass closure:
--      - Revokes direct INSERT on public.programmes from PUBLIC, anon, authenticated.
--      - Revokes ALL direct privileges (SELECT, INSERT, UPDATE, DELETE, TRUNCATE)
--        on public.invitation_dispatch_reservations from PUBLIC, anon, authenticated,
--        and service_role (RPC-only access).
--      - Installs defense-in-depth BEFORE INSERT/UPDATE triggers blocking
--        CURRENT_USER IN ('authenticated', 'anon') and enforcing server-controlled
--        timestamps, immutable identities, and terminal-state immutability.
--      - Installs BEFORE INSERT trigger on public.finance_audit_log reserving
--        sensitive audit actions (PROGRAMME_CREATED, INVITATION_RESENT,
--        INVITATION_DISPATCH_FAILED, INVITATION_DISPATCH_UNCERTAIN, PROVISION_USER)
--        exclusively for controlled server/definer execution (cannot be forged
--        by authenticated or anon callers).
--   3. Narrow SECURITY DEFINER RPCs (owned by clasptek_governance_definer,
--      fixed search_path = pg_catalog, public, auth, zero dynamic SQL, EXECUTE
--      granted to authenticated only):
--      - public.create_programme_with_audit(...)
--      - public.reserve_invitation_dispatch(...)
--      - public.finalize_invitation_dispatch(...)
--      - public.activate_provisioned_user_with_audit(...) (fail-closed activation
--        from 'invited' -> 'active' atomically with PROVISION_USER audit record)
--   4. Row-scoped multi-tenant RLS corrections (zero permission expansion;
--      replaces unordered LIMIT 1 get_auth_tenant_id() only on targeted policies):
--      - public.get_auth_user_role_in_tenant(UUID)
--      - audit_log_manager_select -> is_tenant_membership_reader(tenant_id)
--      - audit_log_staff_insert -> row-scoped role check (excludes STUDENT)
--      - programmes_admin_insert -> restricted to clasptek_governance_definer
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- =============================================================================
-- COMPONENT 0 — DEDICATED LEAST-PRIVILEGE DEFINER ROLE & ROW-SCOPED HELPER
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'clasptek_governance_definer') THEN
    CREATE ROLE clasptek_governance_definer
      NOLOGIN
      NOINHERIT
      NOBYPASSRLS
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE;
  END IF;
END
$$;

-- Allow migration role to assign function ownership under PG16/17 non-superuser CREATEROLE rules
DO $$
BEGIN
  IF NOT pg_catalog.pg_has_role(CURRENT_USER, 'clasptek_governance_definer', 'SET') THEN
    EXECUTE pg_catalog.format('GRANT clasptek_governance_definer TO %I WITH SET TRUE', CURRENT_USER);
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO clasptek_governance_definer;
-- PG17 non-superuser CREATEROLE requires the new owner to hold CREATE on schema public
-- during ALTER FUNCTION ... OWNER TO. Granted strictly inside this transaction and
-- immediately revoked before COMMIT so clasptek_governance_definer retains ZERO CREATE privilege.
GRANT CREATE ON SCHEMA public TO clasptek_governance_definer;
GRANT EXECUTE ON FUNCTION public.is_super_admin_in_tenant(UUID) TO clasptek_governance_definer;

-- Managed Supabase hosts grant postgres USAGE on schema auth WITHOUT GRANT OPTION,
-- so postgres cannot grant schema auth USAGE to a custom NOLOGIN definer role.
-- These minimal postgres-owned wrappers read ONLY the caller's request JWT GUCs
-- (never auth.users) and are EXECUTE-granted strictly to clasptek_governance_definer.
CREATE OR REPLACE FUNCTION public._gov_auth_uid()
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, auth
AS $$
  SELECT auth.uid();
$$;

CREATE OR REPLACE FUNCTION public._gov_auth_role()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, auth
AS $$
  SELECT auth.role();
$$;

REVOKE ALL ON FUNCTION public._gov_auth_uid() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._gov_auth_role() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._gov_auth_uid() TO clasptek_governance_definer;
GRANT EXECUTE ON FUNCTION public._gov_auth_role() TO clasptek_governance_definer;

-- Row-scoped active canonical role helper (eliminates LIMIT 1 ambiguity without broadening roles)
CREATE OR REPLACE FUNCTION public.get_auth_user_role_in_tenant(p_tenant_id UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
  SELECT CASE
    WHEN p_tenant_id IS NULL OR auth.uid() IS NULL THEN NULL
    ELSE (
      SELECT tm.role
      FROM public.tenant_memberships tm
      WHERE tm.tenant_id = p_tenant_id
        AND tm.user_id = auth.uid()
        AND tm.status = 'active'
      LIMIT 1
    )
  END;
$$;

REVOKE ALL ON FUNCTION public.get_auth_user_role_in_tenant(UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_auth_user_role_in_tenant(UUID)
  TO authenticated, clasptek_governance_definer;

-- =============================================================================
-- COMPONENT 1 — ROW-SCOPED MULTI-TENANT RLS & RESERVED AUDIT ACTION GUARD
-- =============================================================================

ALTER TABLE public.finance_audit_log ENABLE ROW LEVEL SECURITY;

-- Preserve M1 D1 table grants (authenticated = SELECT, INSERT; service_role = INSERT; zero DELETE/TRUNCATE)
-- Grant ONLY INSERT to clasptek_governance_definer (zero SELECT/UPDATE/DELETE on audit history)
GRANT INSERT ON TABLE public.finance_audit_log TO clasptek_governance_definer;

-- Replace LIMIT 1 get_auth_tenant_id() on audit_log_manager_select with exact equivalent
-- row-scoped helper (SUPER_ADMIN & FINANCE_MANAGER only — identical role set, zero expansion).
DROP POLICY IF EXISTS audit_log_manager_select ON public.finance_audit_log;
CREATE POLICY audit_log_manager_select
  ON public.finance_audit_log
  FOR SELECT
  TO authenticated
  USING (public.is_tenant_membership_reader(tenant_id));

-- Replace LIMIT 1 get_auth_tenant_id() on audit_log_staff_insert with row-scoped role check.
-- Strictly excludes STUDENT from audit log insertion (zero expansion).
DROP POLICY IF EXISTS audit_log_staff_insert ON public.finance_audit_log;
CREATE POLICY audit_log_staff_insert
  ON public.finance_audit_log
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.get_auth_user_role_in_tenant(tenant_id) IN (
      'SUPER_ADMIN', 'FINANCE_MANAGER', 'FINANCE_STAFF', 'FINANCE_VIEWER', 'STAFF', 'FACILITATOR'
    )
    AND (
      actor_id = auth.uid()
      OR (
        actor_id IS NULL
        AND public.get_auth_user_role_in_tenant(tenant_id) IN (
          'SUPER_ADMIN', 'FINANCE_MANAGER', 'FINANCE_STAFF', 'STAFF'
        )
      )
    )
  );

-- Explicit least-privilege INSERT policy for clasptek_governance_definer
-- - Authenticated RPCs require actor_id = auth.uid() and active Super Admin in tenant
-- - Server-only finalize_invitation_dispatch (service_role EXECUTE only) may insert
--   invitation outcome audit actions with a validated non-null Super Admin actor_id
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
      public._gov_auth_role() = 'service_role'
      AND actor_id IS NOT NULL
      AND action IN (
        'INVITATION_RESENT',
        'INVITATION_DISPATCH_FAILED',
        'INVITATION_DISPATCH_UNCERTAIN'
      )
    )
  );

-- Prevent authenticated, anon, AND service_role callers from forging sensitive controlled audit actions directly
-- (Only clasptek_governance_definer executing inside the 4 audited RPCs may write these actions;
--  M1 service_role INSERT-only remains fully intact for all ordinary audit actions.)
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
      'PROVISION_USER'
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

DROP TRIGGER IF EXISTS trg_finance_audit_log_reserved_actions ON public.finance_audit_log;
CREATE TRIGGER trg_finance_audit_log_reserved_actions
  BEFORE INSERT ON public.finance_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_reserved_audit_actions();

-- Minimal SELECT grants for definer role on memberships & personnel (scoped by RLS)
GRANT SELECT, UPDATE ON TABLE public.tenant_memberships TO clasptek_governance_definer;
GRANT SELECT ON TABLE public.personnel TO clasptek_governance_definer;

DROP POLICY IF EXISTS memberships_governance_definer_select ON public.tenant_memberships;
CREATE POLICY memberships_governance_definer_select
  ON public.tenant_memberships
  FOR SELECT
  TO clasptek_governance_definer
  USING (
    public.is_super_admin_in_tenant(tenant_id)
    OR public._gov_auth_role() = 'service_role'
  );

DROP POLICY IF EXISTS memberships_governance_definer_update_invited ON public.tenant_memberships;
CREATE POLICY memberships_governance_definer_update_invited
  ON public.tenant_memberships
  FOR UPDATE
  TO clasptek_governance_definer
  USING (
    public.is_super_admin_in_tenant(tenant_id)
    AND status = 'invited'
  )
  WITH CHECK (
    public.is_super_admin_in_tenant(tenant_id)
    AND status = 'active'
  );

DROP POLICY IF EXISTS personnel_governance_definer_select ON public.personnel;
CREATE POLICY personnel_governance_definer_select
  ON public.personnel
  FOR SELECT
  TO clasptek_governance_definer
  USING (public.is_super_admin_in_tenant(tenant_id));

-- =============================================================================
-- COMPONENT 2 — ATOMIC PROGRAMME CREATION & DIRECT-INSERT BYPASS CLOSURE
-- =============================================================================

ALTER TABLE public.programmes ENABLE ROW LEVEL SECURITY;

-- Close direct INSERT path for authenticated & anon (only controlled RPC may insert programmes)
REVOKE INSERT ON TABLE public.programmes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.programmes TO clasptek_governance_definer;

DROP POLICY IF EXISTS programmes_admin_insert ON public.programmes;
DROP POLICY IF EXISTS programmes_governance_definer_insert ON public.programmes;
CREATE POLICY programmes_governance_definer_insert
  ON public.programmes
  FOR INSERT
  TO clasptek_governance_definer
  WITH CHECK (public.is_super_admin_in_tenant(tenant_id));

DROP POLICY IF EXISTS programmes_governance_definer_select ON public.programmes;
CREATE POLICY programmes_governance_definer_select
  ON public.programmes
  FOR SELECT
  TO clasptek_governance_definer
  USING (public.is_super_admin_in_tenant(tenant_id));

-- Defense-in-depth BEFORE INSERT trigger blocking direct caller insertion
CREATE OR REPLACE FUNCTION public.enforce_programme_creation_audit_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, auth
AS $$
BEGIN
  IF CURRENT_USER IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'PROGRAMME_RPC_REQUIRED: Direct programme insertion is prohibited. Use public.create_programme_with_audit().'
      USING ERRCODE = 'P0012';
  END IF;

  IF CURRENT_USER = 'clasptek_governance_definer' THEN
    IF public._gov_auth_uid() IS NULL THEN
      RAISE EXCEPTION 'UNAUTHORIZED: Authenticated user context is required.'
        USING ERRCODE = '28000';
    END IF;
    IF NOT public.is_super_admin_in_tenant(NEW.tenant_id) THEN
      RAISE EXCEPTION 'FORBIDDEN: Only an active Super Admin in the target tenant may create academic programmes.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_programme_creation_audit_guard()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_programme_creation_audit_guard ON public.programmes;
CREATE TRIGGER trg_programme_creation_audit_guard
  BEFORE INSERT ON public.programmes
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_programme_creation_audit_guard();

-- Narrow SECURITY DEFINER RPC owned by clasptek_governance_definer (zero BYPASSRLS)
CREATE OR REPLACE FUNCTION public.create_programme_with_audit(
  p_tenant_id UUID,
  p_programme_id TEXT,
  p_audit_id TEXT,
  p_code TEXT,
  p_name TEXT,
  p_description TEXT,
  p_duration_weeks INTEGER,
  p_session_count INTEGER,
  p_tuition_fee NUMERIC,
  p_max_discount_pct NUMERIC,
  p_allow_installments BOOLEAN,
  p_installment_first_pct NUMERIC,
  p_installment_second_pct NUMERIC,
  p_status TEXT,
  p_category TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
DECLARE
  v_actor_id UUID;
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_code TEXT := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_code, '')));
  v_name TEXT := pg_catalog.btrim(COALESCE(p_name, ''));
  v_desc TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_description, '')), '');
  v_status TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_status, 'active')));
  v_category TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_category, '')), '');
  v_prog_id TEXT := pg_catalog.btrim(COALESCE(p_programme_id, ''));
  v_aud_id TEXT := pg_catalog.btrim(COALESCE(p_audit_id, ''));
  v_metadata JSONB;
  v_inserted public.programmes%ROWTYPE;
BEGIN
  -- 1. Explicit identity & target-tenant Super Admin authorization FIRST
  v_actor_id := public._gov_auth_uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '28000';
  END IF;

  IF p_tenant_id IS NULL OR NOT public.is_super_admin_in_tenant(p_tenant_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: Only an active Super Admin in the target organization can create academic programmes.'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Strict canonical 14.0.0 input validation (zero examination/assessment fields)
  IF v_prog_id = '' OR v_aud_id = '' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Programme ID and audit ID are required.'
      USING ERRCODE = '22023';
  END IF;

  IF v_code !~ '^[A-Z0-9][A-Z0-9_-]{1,31}$' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Programme code must be 2-32 characters (A-Z, 0-9, hyphen, underscore).'
      USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.char_length(v_name) < 2 OR pg_catalog.char_length(v_name) > 160 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Programme name must be 2-160 characters.'
      USING ERRCODE = '22023';
  END IF;

  IF v_desc IS NOT NULL AND pg_catalog.char_length(v_desc) > 2000 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Description must not exceed 2000 characters.'
      USING ERRCODE = '22023';
  END IF;

  IF p_duration_weeks IS NULL OR p_duration_weeks <= 0 OR p_duration_weeks > 520 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Duration (weeks) must be between 1 and 520.'
      USING ERRCODE = '22023';
  END IF;

  IF p_session_count IS NULL OR p_session_count <= 0 OR p_session_count > 2000 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Session count must be between 1 and 2000.'
      USING ERRCODE = '22023';
  END IF;

  IF p_tuition_fee IS NULL OR p_tuition_fee < 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Tuition fee must be non-negative.'
      USING ERRCODE = '22023';
  END IF;

  IF p_max_discount_pct IS NULL OR p_max_discount_pct < 0 OR p_max_discount_pct > 100 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Maximum discount percentage must be between 0 and 100.'
      USING ERRCODE = '22023';
  END IF;

  IF p_allow_installments IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: allow_installments flag is required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_installment_first_pct IS NULL OR p_installment_first_pct < 0 OR p_installment_first_pct > 100
     OR p_installment_second_pct IS NULL OR p_installment_second_pct < 0 OR p_installment_second_pct > 100 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Instalment percentages must be between 0 and 100.'
      USING ERRCODE = '22023';
  END IF;

  IF p_allow_installments AND (p_installment_first_pct + p_installment_second_pct) <> 100 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Instalment percentages must total 100 when instalments are enabled.'
      USING ERRCODE = '22023';
  END IF;

  IF v_status NOT IN ('active', 'draft') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Initial programme status must be active or draft.'
      USING ERRCODE = '22023';
  END IF;

  IF v_category IS NOT NULL AND pg_catalog.char_length(v_category) > 80 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Category must not exceed 80 characters.'
      USING ERRCODE = '22023';
  END IF;

  v_metadata := CASE
    WHEN v_category IS NOT NULL THEN pg_catalog.jsonb_build_object('category', v_category)
    ELSE '{}'::jsonb
  END;

  -- 3. Atomic Step 1: Insert mandatory PROGRAMME_CREATED audit record (server-derived actor_id)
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
    'PROGRAMME_CREATED',
    'programme',
    v_prog_id,
    v_code || ' — ' || v_name,
    NULL,
    pg_catalog.jsonb_build_object(
      'code', v_code,
      'name', v_name,
      'status', v_status,
      'tuition_fee', p_tuition_fee,
      'duration_weeks', p_duration_weeks,
      'session_count', p_session_count
    ),
    'Programme created via atomic academic programme management RPC.',
    v_actor_id,
    'Super Admin',
    'programme_management',
    v_now
  );

  -- 4. Atomic Step 2: Insert canonical programme row (rolls back Step 1 on any error)
  INSERT INTO public.programmes (
    id,
    tenant_id,
    code,
    name,
    description,
    duration_weeks,
    session_count,
    tuition_fee,
    max_discount_pct,
    allow_installments,
    installment_first_pct,
    installment_second_pct,
    status,
    metadata,
    created_at,
    updated_at
  ) VALUES (
    v_prog_id,
    p_tenant_id,
    v_code,
    v_name,
    v_desc,
    p_duration_weeks,
    p_session_count,
    p_tuition_fee,
    p_max_discount_pct,
    p_allow_installments,
    p_installment_first_pct,
    p_installment_second_pct,
    v_status,
    v_metadata,
    v_now,
    v_now
  )
  RETURNING * INTO v_inserted;

  RETURN pg_catalog.to_jsonb(v_inserted);
END;
$$;

ALTER FUNCTION public.create_programme_with_audit(
  UUID, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, NUMERIC, NUMERIC, BOOLEAN, NUMERIC, NUMERIC, TEXT, TEXT
) OWNER TO clasptek_governance_definer;

REVOKE ALL ON FUNCTION public.create_programme_with_audit(
  UUID, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, NUMERIC, NUMERIC, BOOLEAN, NUMERIC, NUMERIC, TEXT, TEXT
) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.create_programme_with_audit(
  UUID, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, NUMERIC, NUMERIC, BOOLEAN, NUMERIC, NUMERIC, TEXT, TEXT
) TO authenticated;

-- =============================================================================
-- COMPONENT 3 — DURABLE RPC-ONLY INVITATION DISPATCH RESERVATIONS
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.invitation_dispatch_reservations (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE RESTRICT,
  target_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  target_email TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RESERVED', 'ACCEPTED', 'REJECTED', 'UNCERTAIN')),
  provider_status INTEGER NULL,
  error_code TEXT NULL,
  audit_log_id TEXT NULL,
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  expires_at TIMESTAMPTZ NOT NULL,
  finalized_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_inv_dispatch_target_window
  ON public.invitation_dispatch_reservations (tenant_id, target_user_id, reserved_at DESC);

CREATE INDEX IF NOT EXISTS idx_inv_dispatch_actor_window
  ON public.invitation_dispatch_reservations (tenant_id, actor_id, reserved_at DESC);

ALTER TABLE public.invitation_dispatch_reservations ENABLE ROW LEVEL SECURITY;

-- RPC-only access: zero direct privileges for PUBLIC, anon, authenticated, or service_role
REVOKE ALL PRIVILEGES
  ON TABLE public.invitation_dispatch_reservations
  FROM PUBLIC, anon, authenticated, service_role;

GRANT SELECT, INSERT, UPDATE
  ON TABLE public.invitation_dispatch_reservations
  TO clasptek_governance_definer;

-- Drop any prior direct-caller policies
DROP POLICY IF EXISTS inv_dispatch_reservations_super_admin_select
  ON public.invitation_dispatch_reservations;
DROP POLICY IF EXISTS inv_dispatch_reservations_super_admin_insert
  ON public.invitation_dispatch_reservations;
DROP POLICY IF EXISTS inv_dispatch_reservations_super_admin_update
  ON public.invitation_dispatch_reservations;

DROP POLICY IF EXISTS inv_dispatch_definer_select
  ON public.invitation_dispatch_reservations;
CREATE POLICY inv_dispatch_definer_select
  ON public.invitation_dispatch_reservations
  FOR SELECT
  TO clasptek_governance_definer
  USING (
    (public.is_super_admin_in_tenant(tenant_id) AND actor_id = public._gov_auth_uid())
    OR public._gov_auth_role() = 'service_role'
  );

DROP POLICY IF EXISTS inv_dispatch_definer_insert
  ON public.invitation_dispatch_reservations;
CREATE POLICY inv_dispatch_definer_insert
  ON public.invitation_dispatch_reservations
  FOR INSERT
  TO clasptek_governance_definer
  WITH CHECK (
    public.is_super_admin_in_tenant(tenant_id)
    AND actor_id = public._gov_auth_uid()
  );

DROP POLICY IF EXISTS inv_dispatch_definer_update
  ON public.invitation_dispatch_reservations;
CREATE POLICY inv_dispatch_definer_update
  ON public.invitation_dispatch_reservations
  FOR UPDATE
  TO clasptek_governance_definer
  USING (
    (public.is_super_admin_in_tenant(tenant_id) AND actor_id = public._gov_auth_uid() AND status = 'RESERVED')
    OR (public._gov_auth_role() = 'service_role' AND status = 'RESERVED')
  )
  WITH CHECK (
    (public.is_super_admin_in_tenant(tenant_id) AND actor_id = public._gov_auth_uid() AND status IN ('ACCEPTED', 'REJECTED', 'UNCERTAIN'))
    OR (public._gov_auth_role() = 'service_role' AND status IN ('ACCEPTED', 'REJECTED', 'UNCERTAIN'))
  );

-- Defense-in-depth trigger enforcing immutability & server-controlled transitions
CREATE OR REPLACE FUNCTION public.enforce_invitation_dispatch_reservation_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, auth
AS $$
BEGIN
  IF CURRENT_USER IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'RESERVATION_RPC_REQUIRED: Direct modification of invitation_dispatch_reservations is prohibited.'
      USING ERRCODE = 'P0014';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'RESERVED' OR NEW.finalized_at IS NOT NULL OR NEW.audit_log_id IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_INITIAL_RESERVATION_STATE: New reservations must start as unfinalized RESERVED.'
        USING ERRCODE = 'P0014';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.target_user_id IS DISTINCT FROM OLD.target_user_id
       OR NEW.actor_id IS DISTINCT FROM OLD.actor_id
       OR NEW.target_email IS DISTINCT FROM OLD.target_email
       OR NEW.reserved_at IS DISTINCT FROM OLD.reserved_at
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
      RAISE EXCEPTION 'RESERVATION_IDENTITY_IMMUTABLE: Reservation identity and timestamps cannot be modified.'
        USING ERRCODE = 'P0014';
    END IF;

    IF OLD.status <> 'RESERVED' THEN
      RAISE EXCEPTION 'RESERVATION_TERMINAL_IMMUTABLE: Terminal reservation state "%" cannot be modified.', OLD.status
        USING ERRCODE = 'P0009';
    END IF;

    IF NEW.status NOT IN ('ACCEPTED', 'REJECTED', 'UNCERTAIN') OR NEW.audit_log_id IS NULL OR NEW.finalized_at IS NULL THEN
      RAISE EXCEPTION 'INVALID_FINALIZATION_STATE: Finalization must record ACCEPTED, REJECTED, or UNCERTAIN with audit_log_id and finalized_at.'
        USING ERRCODE = 'P0014';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_invitation_dispatch_reservation_guard()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_invitation_dispatch_reservation_guard
  ON public.invitation_dispatch_reservations;
CREATE TRIGGER trg_invitation_dispatch_reservation_guard
  BEFORE INSERT OR UPDATE ON public.invitation_dispatch_reservations
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_invitation_dispatch_reservation_guard();

-- Concurrency-safe reservation RPC (SECURITY DEFINER, owned by clasptek_governance_definer)
CREATE OR REPLACE FUNCTION public.reserve_invitation_dispatch(
  p_tenant_id UUID,
  p_target_user_id UUID,
  p_target_email TEXT,
  p_cooldown_seconds INTEGER DEFAULT 60,
  p_actor_limit INTEGER DEFAULT 10,
  p_actor_window_seconds INTEGER DEFAULT 600
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
DECLARE
  v_actor_id UUID;
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_email TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_target_email, '')));
  v_cooldown INT := GREATEST(COALESCE(p_cooldown_seconds, 60), 1);
  v_limit INT := GREATEST(COALESCE(p_actor_limit, 10), 1);
  v_window INT := GREATEST(COALESCE(p_actor_window_seconds, 600), 1);
  v_actor_lock BIGINT;
  v_target_lock BIGINT;
  v_mem_status TEXT;
  v_pers_status TEXT;
  v_recent_status TEXT;
  v_recent_at TIMESTAMPTZ;
  v_actor_count INT;
  v_oldest_actor_at TIMESTAMPTZ;
  v_retry_after INT;
  v_reservation_id UUID;
BEGIN
  v_actor_id := public._gov_auth_uid();
  IF v_actor_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'http_status', 401,
      'code', 'UNAUTHORIZED',
      'error', 'Authentication required.'
    );
  END IF;

  IF p_tenant_id IS NULL OR p_target_user_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'http_status', 400,
      'code', 'INVALID_REQUEST',
      'error', 'Organization context and target user are required.'
    );
  END IF;

  IF NOT public.is_super_admin_in_tenant(p_tenant_id) THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'http_status', 403,
      'code', 'FORBIDDEN',
      'error', 'Only an active Super Admin in this organization can dispatch portal invitations.'
    );
  END IF;

  IF v_email = '' OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'http_status', 422,
      'code', 'NO_REGISTERED_EMAIL',
      'error', 'Target account has no valid registered email address.'
    );
  END IF;

  -- Deterministic ascending advisory locks (deadlock-free serialization across instances)
  v_actor_lock := ('x' || pg_catalog.substr(pg_catalog.md5('inv_actor:' || p_tenant_id::TEXT || ':' || v_actor_id::TEXT), 1, 16))::bit(64)::bigint;
  v_target_lock := ('x' || pg_catalog.substr(pg_catalog.md5('inv_target:' || p_tenant_id::TEXT || ':' || p_target_user_id::TEXT), 1, 16))::bit(64)::bigint;

  IF v_actor_lock <= v_target_lock THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(v_actor_lock);
    IF v_target_lock <> v_actor_lock THEN
      PERFORM pg_catalog.pg_advisory_xact_lock(v_target_lock);
    END IF;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock(v_target_lock);
    PERFORM pg_catalog.pg_advisory_xact_lock(v_actor_lock);
  END IF;

  -- 1. Verify membership in tenant is in 'invited' lifecycle state
  SELECT tm.status
  INTO v_mem_status
  FROM public.tenant_memberships tm
  WHERE tm.tenant_id = p_tenant_id
    AND tm.user_id = p_target_user_id;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'http_status', 404,
      'code', 'MEMBERSHIP_NOT_FOUND',
      'error', 'User account not found within this organization.'
    );
  END IF;

  IF v_mem_status <> 'invited' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'http_status', 409,
      'code', 'NOT_IN_INVITED_STATE',
      'error', CASE
        WHEN v_mem_status = 'active' THEN 'This account is already active. Use the password reset workflow instead.'
        ELSE 'Invitations can only be resent to accounts in the invited state.'
      END
    );
  END IF;

  -- 2. Verify linked personnel status in tenant (if linked)
  SELECT p.employment_status
  INTO v_pers_status
  FROM public.personnel p
  WHERE p.tenant_id = p_tenant_id
    AND p.user_id = p_target_user_id
  LIMIT 1;

  IF v_pers_status IN ('deactivated', 'terminated', 'suspended') THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'http_status', 409,
      'code', 'PERSONNEL_INACTIVE',
      'error', 'Cannot invite a deactivated, suspended or terminated personnel account.'
    );
  END IF;

  -- 3. Durable per-target cooldown (RESERVED, ACCEPTED, UNCERTAIN, provider-429 REJECTED)
  SELECT r.status, r.reserved_at
  INTO v_recent_status, v_recent_at
  FROM public.invitation_dispatch_reservations r
  WHERE r.tenant_id = p_tenant_id
    AND r.target_user_id = p_target_user_id
    AND r.reserved_at > (v_now - pg_catalog.make_interval(secs => v_cooldown))
    AND (
      r.status IN ('RESERVED', 'ACCEPTED', 'UNCERTAIN')
      OR (r.status = 'REJECTED' AND r.provider_status = 429)
    )
  ORDER BY r.reserved_at DESC
  LIMIT 1;

  IF FOUND THEN
    v_retry_after := GREATEST(
      1,
      pg_catalog.ceil(EXTRACT(EPOCH FROM ((v_recent_at + pg_catalog.make_interval(secs => v_cooldown)) - v_now)))::INT
    );
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'http_status', 429,
      'code', CASE WHEN v_recent_status = 'UNCERTAIN' THEN 'INVITATION_UNCERTAIN_COOLDOWN' ELSE 'INVITATION_COOLDOWN' END,
      'retry_after_seconds', v_retry_after,
      'error', CASE
        WHEN v_recent_status = 'UNCERTAIN' THEN 'A recent invitation attempt had an uncertain provider outcome. Wait for the cooldown window before retrying to avoid duplicate emails.'
        WHEN v_recent_status = 'RESERVED' THEN 'An invitation dispatch for this user is already in progress. Please wait before retrying.'
        ELSE 'An invitation was sent to this user recently. Please wait before resending.'
      END
    );
  END IF;

  -- 4. Durable per-actor sliding-window quota
  SELECT pg_catalog.count(*)::INT, pg_catalog.min(r.reserved_at)
  INTO v_actor_count, v_oldest_actor_at
  FROM public.invitation_dispatch_reservations r
  WHERE r.tenant_id = p_tenant_id
    AND r.actor_id = v_actor_id
    AND r.reserved_at > (v_now - pg_catalog.make_interval(secs => v_window));

  IF v_actor_count >= v_limit THEN
    v_retry_after := GREATEST(
      1,
      pg_catalog.ceil(EXTRACT(EPOCH FROM ((COALESCE(v_oldest_actor_at, v_now) + pg_catalog.make_interval(secs => v_window)) - v_now)))::INT
    );
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'http_status', 429,
      'code', 'INVITATION_RATE_LIMITED',
      'retry_after_seconds', v_retry_after,
      'error', 'Too many invitation requests. Please try again later.'
    );
  END IF;

  -- 5. Persist durable server-timestamped RESERVED slot
  INSERT INTO public.invitation_dispatch_reservations (
    tenant_id,
    target_user_id,
    actor_id,
    target_email,
    status,
    reserved_at,
    expires_at
  ) VALUES (
    p_tenant_id,
    p_target_user_id,
    v_actor_id,
    v_email,
    'RESERVED',
    v_now,
    v_now + pg_catalog.make_interval(secs => v_cooldown)
  )
  RETURNING id INTO v_reservation_id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'http_status', 200,
    'reservation_id', v_reservation_id
  );
END;
$$;

ALTER FUNCTION public.reserve_invitation_dispatch(
  UUID, UUID, TEXT, INTEGER, INTEGER, INTEGER
) OWNER TO clasptek_governance_definer;

REVOKE ALL ON FUNCTION public.reserve_invitation_dispatch(
  UUID, UUID, TEXT, INTEGER, INTEGER, INTEGER
) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.reserve_invitation_dispatch(
  UUID, UUID, TEXT, INTEGER, INTEGER, INTEGER
) TO authenticated;

-- Remove prior 7-arg signature (which was executable by authenticated callers)
DROP FUNCTION IF EXISTS public.finalize_invitation_dispatch(
  UUID, UUID, TEXT, INTEGER, TEXT, TEXT, TEXT
);

-- Server-only atomic finalization RPC (SECURITY DEFINER, owned by clasptek_governance_definer)
-- FR-07 Section 10: EXECUTE restricted strictly to service_role so authenticated callers
-- CANNOT fabricate ACCEPTED / INVITATION_RESENT provider-delivery evidence via PostgREST.
CREATE OR REPLACE FUNCTION public.finalize_invitation_dispatch(
  p_tenant_id UUID,
  p_actor_id UUID,
  p_reservation_id UUID,
  p_outcome TEXT,
  p_provider_status INTEGER DEFAULT NULL,
  p_error_code TEXT DEFAULT NULL,
  p_audit_id TEXT DEFAULT NULL,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_outcome TEXT := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_outcome, '')));
  v_res public.invitation_dispatch_reservations%ROWTYPE;
  v_is_super_admin BOOLEAN := FALSE;
  v_audit_id TEXT;
  v_audit_action TEXT;
  v_audit_reason TEXT;
BEGIN
  -- Defense-in-depth: finalization records a server-observed provider outcome only
  IF COALESCE(public._gov_auth_role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'FORBIDDEN: Only the trusted server dispatch handler (service_role) may finalize invitation outcomes.'
      USING ERRCODE = '42501';
  END IF;

  IF p_tenant_id IS NULL OR p_actor_id IS NULL OR p_reservation_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Tenant ID, actor ID, and reservation ID are required.'
      USING ERRCODE = '22023';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.tenant_memberships tm
    WHERE tm.tenant_id = p_tenant_id
      AND tm.user_id = p_actor_id
      AND tm.role = 'SUPER_ADMIN'
      AND tm.status = 'active'
  ) INTO v_is_super_admin;

  IF NOT v_is_super_admin THEN
    RAISE EXCEPTION 'FORBIDDEN: Actor is not an active Super Admin in the target tenant.'
      USING ERRCODE = '42501';
  END IF;

  IF v_outcome NOT IN ('ACCEPTED', 'REJECTED', 'UNCERTAIN') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Outcome must be ACCEPTED, REJECTED, or UNCERTAIN.'
      USING ERRCODE = '22023';
  END IF;

  -- Select first under SELECT RLS so terminal rows return idempotent replay / P0009
  -- instead of being hidden by the strict UPDATE (status = 'RESERVED') USING clause.
  SELECT *
  INTO v_res
  FROM public.invitation_dispatch_reservations r
  WHERE r.id = p_reservation_id
    AND r.tenant_id = p_tenant_id
    AND r.actor_id = p_actor_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESERVATION_NOT_FOUND: Invitation dispatch reservation could not be located for this actor and tenant.'
      USING ERRCODE = 'P0002';
  END IF;

  -- Idempotent replay on identical terminal outcome; reject conflicting outcome
  IF v_res.status <> 'RESERVED' THEN
    IF v_res.status = v_outcome THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', TRUE,
        'reservation_id', v_res.id,
        'status', v_res.status,
        'audit_log_id', v_res.audit_log_id,
        'idempotent_replay', TRUE
      );
    END IF;
    RAISE EXCEPTION 'RESERVATION_ALREADY_FINALIZED: Invitation dispatch reservation is already finalized as %.', v_res.status
      USING ERRCODE = 'P0009';
  END IF;

  -- Re-lock strictly while status = 'RESERVED' (serializes concurrent finalization attempts)
  SELECT *
  INTO v_res
  FROM public.invitation_dispatch_reservations r
  WHERE r.id = p_reservation_id
    AND r.tenant_id = p_tenant_id
    AND r.actor_id = p_actor_id
    AND r.status = 'RESERVED'
  FOR UPDATE;

  IF NOT FOUND THEN
    SELECT * INTO v_res
    FROM public.invitation_dispatch_reservations r
    WHERE r.id = p_reservation_id AND r.tenant_id = p_tenant_id AND r.actor_id = p_actor_id;
    IF FOUND AND v_res.status = v_outcome THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', TRUE,
        'reservation_id', v_res.id,
        'status', v_res.status,
        'audit_log_id', v_res.audit_log_id,
        'idempotent_replay', TRUE
      );
    END IF;
    RAISE EXCEPTION 'RESERVATION_ALREADY_FINALIZED: Invitation dispatch reservation was concurrently finalized.'
      USING ERRCODE = 'P0009';
  END IF;

  v_audit_id := COALESCE(
    NULLIF(pg_catalog.btrim(COALESCE(p_audit_id, '')), ''),
    'aud_inv_' || pg_catalog.replace(p_reservation_id::TEXT, '-', '')
  );

  v_audit_action := CASE v_outcome
    WHEN 'ACCEPTED' THEN 'INVITATION_RESENT'
    WHEN 'UNCERTAIN' THEN 'INVITATION_DISPATCH_UNCERTAIN'
    ELSE 'INVITATION_DISPATCH_FAILED'
  END;

  v_audit_reason := COALESCE(
    NULLIF(pg_catalog.btrim(COALESCE(p_reason, '')), ''),
    CASE v_outcome
      WHEN 'ACCEPTED' THEN 'Invitation to ' || v_res.target_email || ' accepted for delivery by authentication provider.'
      WHEN 'UNCERTAIN' THEN 'Invitation dispatch to ' || v_res.target_email || ' encountered an uncertain network/provider timeout; cooldown lease retained.'
      ELSE 'Invitation dispatch to ' || v_res.target_email || ' rejected by authentication provider.'
    END
  );

  UPDATE public.invitation_dispatch_reservations
  SET status = v_outcome,
      provider_status = p_provider_status,
      error_code = NULLIF(pg_catalog.btrim(COALESCE(p_error_code, '')), ''),
      audit_log_id = v_audit_id,
      finalized_at = v_now
  WHERE id = v_res.id;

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
    v_audit_id,
    p_tenant_id,
    v_audit_action,
    'user',
    v_res.target_user_id::TEXT,
    v_res.target_email,
    NULL,
    pg_catalog.jsonb_build_object(
      'status', 'invited',
      'reservationId', v_res.id,
      'dispatchOutcome', v_outcome,
      'providerStatus', p_provider_status,
      'errorCode', NULLIF(pg_catalog.btrim(COALESCE(p_error_code, '')), '')
    ),
    v_audit_reason,
    p_actor_id,
    'Super Admin',
    'people_and_access',
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'reservation_id', v_res.id,
    'status', v_outcome,
    'audit_log_id', v_audit_id,
    'idempotent_replay', FALSE
  );
END;
$$;

ALTER FUNCTION public.finalize_invitation_dispatch(
  UUID, UUID, UUID, TEXT, INTEGER, TEXT, TEXT, TEXT
) OWNER TO clasptek_governance_definer;

REVOKE ALL ON FUNCTION public.finalize_invitation_dispatch(
  UUID, UUID, UUID, TEXT, INTEGER, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.finalize_invitation_dispatch(
  UUID, UUID, UUID, TEXT, INTEGER, TEXT, TEXT, TEXT
) TO service_role;

-- =============================================================================
-- COMPONENT 4 — FAIL-CLOSED PROVISIONED USER ACTIVATION + AUDIT RPC (D-05-PRV)
-- Activates a newly provisioned membership strictly from 'invited' -> 'active'
-- atomically with mandatory PROVISION_USER audit record in one transaction.
-- Any failure rolls back both so incomplete provisioning NEVER grants active access.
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
  v_aud_id TEXT := pg_catalog.btrim(COALESCE(p_audit_id, ''));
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

  IF p_target_user_id IS NULL OR pg_catalog.btrim(COALESCE(p_personnel_id, '')) = '' OR v_aud_id = '' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Target user, personnel ID, and audit ID are required.'
      USING ERRCODE = '22023';
  END IF;

  -- Select first under SELECT RLS so already-active rows raise explicit P0009
  -- instead of being hidden by the strict UPDATE (status = 'invited') USING clause.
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

  SELECT *
  INTO v_pers
  FROM public.personnel p
  WHERE p.id = p_personnel_id
    AND p.tenant_id = p_tenant_id
    AND p.user_id = p_target_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PERSONNEL_LINK_MISSING: Linked personnel record not found in target organization.'
      USING ERRCODE = 'P0002';
  END IF;

  -- Step 1 (Atomic): Insert mandatory reserved PROVISION_USER audit record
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
    'personnel',
    v_pers.id,
    v_pers.full_name,
    pg_catalog.jsonb_build_object('status', 'invited', 'role', v_mem.role),
    pg_catalog.jsonb_build_object('status', 'active', 'role', v_mem.role, 'employeeId', v_pers.employee_id),
    COALESCE(
      NULLIF(pg_catalog.btrim(COALESCE(p_reason, '')), ''),
      'Admin provisioned user ' || v_pers.full_name || ' (' || v_pers.employee_id || ') with role ' || v_mem.role || '.'
    ),
    v_actor_id,
    'Super Admin',
    'supabase_app',
    v_now
  );

  -- Step 2 (Atomic): Transition membership strictly from 'invited' -> 'active'
  UPDATE public.tenant_memberships
  SET status = 'active',
      updated_at = v_now
  WHERE id = v_mem.id
    AND status = 'invited';

  RETURN pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'user_id', p_target_user_id,
    'personnel_id', v_pers.id,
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

-- Immediately revoke temporary schema CREATE used solely for non-superuser OWNER TO transfer
REVOKE CREATE ON SCHEMA public FROM clasptek_governance_definer;

NOTIFY pgrst, 'reload schema';

COMMIT;