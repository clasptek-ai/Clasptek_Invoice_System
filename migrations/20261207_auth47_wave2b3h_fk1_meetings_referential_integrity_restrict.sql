-- ==============================================================================
-- CLASPTEK AUTH-47 — Wave 2B-3D.3H.11C.FK-1R
-- Forward Migration: Meetings & Cohort Facilitator Composite Foreign-Key Referential Integrity (ON DELETE RESTRICT)
-- Scope: 3 confirmed public.meetings FKs (FK-1A, FK-1B, FK-1C) + behaviourally confirmed public.cohorts.fk_cohorts_facilitator_tenant
-- Authorized execution sequence: Option B (20261202) -> M1 (20261203) -> FK-1 (20261207) -> FK-2 -> Companion (20261206)
-- Note: Repository has no auto-discovery migration runner; explicit operator deployment order applies.
-- ==============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Precondition validation: fail-closed if live catalog differs from expected pre-migration definitions
DO $pre$
DECLARE
  v_rec record;
  v_ok_cnt int := 0;
  v_nn_m boolean;
  v_nn_c boolean;
BEGIN
  SELECT a.attnotnull INTO v_nn_m
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'meetings' AND a.attname = 'tenant_id' AND NOT a.attisdropped;
  IF COALESCE(v_nn_m, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'PRECONDITION_FAILED: public.meetings.tenant_id must be NOT NULL';
  END IF;

  SELECT a.attnotnull INTO v_nn_c
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'cohorts' AND a.attname = 'tenant_id' AND NOT a.attisdropped;
  IF COALESCE(v_nn_c, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'PRECONDITION_FAILED: public.cohorts.tenant_id must be NOT NULL';
  END IF;

  FOR v_rec IN
    SELECT rel.relname::text AS tbl,
           c.conname::text AS conname,
           c.confdeltype::text AS deltype,
           c.confupdtype::text AS updtype,
           c.confmatchtype::text AS matchtype,
           c.confdelsetcols,
           c.convalidated,
           c.condeferrable,
           c.condeferred,
           pg_catalog.pg_get_constraintdef(c.oid, true) AS condef
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public' AND c.contype = 'f'
      AND (
        (rel.relname = 'meetings' AND c.conname IN ('fk_meetings_tenant_facilitator','fk_meetings_tenant_cohort','fk_meetings_tenant_session'))
        OR (rel.relname = 'cohorts' AND c.conname = 'fk_cohorts_facilitator_tenant')
      )
  LOOP
    IF v_rec.deltype <> 'n' OR v_rec.updtype <> 'a' OR v_rec.matchtype <> 's'
       OR v_rec.confdelsetcols IS NOT NULL OR v_rec.convalidated IS NOT TRUE
       OR v_rec.condeferrable IS NOT FALSE OR v_rec.condeferred IS NOT FALSE THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: unexpected properties on %.%: %', v_rec.tbl, v_rec.conname, v_rec.condef;
    END IF;
    IF v_rec.conname = 'fk_meetings_tenant_facilitator' AND v_rec.condef <> 'FOREIGN KEY (tenant_id, facilitator_id) REFERENCES personnel(tenant_id, id) ON DELETE SET NULL' THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: definition drift on %: %', v_rec.conname, v_rec.condef;
    END IF;
    IF v_rec.conname = 'fk_meetings_tenant_cohort' AND v_rec.condef <> 'FOREIGN KEY (tenant_id, cohort_id) REFERENCES cohorts(tenant_id, id) ON DELETE SET NULL' THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: definition drift on %: %', v_rec.conname, v_rec.condef;
    END IF;
    IF v_rec.conname = 'fk_meetings_tenant_session' AND v_rec.condef <> 'FOREIGN KEY (tenant_id, training_session_id) REFERENCES training_sessions(tenant_id, id) ON DELETE SET NULL' THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: definition drift on %: %', v_rec.conname, v_rec.condef;
    END IF;
    IF v_rec.conname = 'fk_cohorts_facilitator_tenant' AND v_rec.condef <> 'FOREIGN KEY (tenant_id, lead_facilitator_id) REFERENCES personnel(tenant_id, id) ON DELETE SET NULL' THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: definition drift on %: %', v_rec.conname, v_rec.condef;
    END IF;
    v_ok_cnt := v_ok_cnt + 1;
  END LOOP;

  IF v_ok_cnt <> 4 THEN
    RAISE EXCEPTION 'PRECONDITION_FAILED: expected 4 target FKs, found %', v_ok_cnt;
  END IF;
END
$pre$;

ALTER TABLE public.meetings
  DROP CONSTRAINT fk_meetings_tenant_facilitator,
  ADD CONSTRAINT fk_meetings_tenant_facilitator
    FOREIGN KEY (tenant_id, facilitator_id)
    REFERENCES public.personnel (tenant_id, id)
    MATCH SIMPLE ON UPDATE NO ACTION ON DELETE RESTRICT,
  DROP CONSTRAINT fk_meetings_tenant_cohort,
  ADD CONSTRAINT fk_meetings_tenant_cohort
    FOREIGN KEY (tenant_id, cohort_id)
    REFERENCES public.cohorts (tenant_id, id)
    MATCH SIMPLE ON UPDATE NO ACTION ON DELETE RESTRICT,
  DROP CONSTRAINT fk_meetings_tenant_session,
  ADD CONSTRAINT fk_meetings_tenant_session
    FOREIGN KEY (tenant_id, training_session_id)
    REFERENCES public.training_sessions (tenant_id, id)
    MATCH SIMPLE ON UPDATE NO ACTION ON DELETE RESTRICT;

ALTER TABLE public.cohorts
  DROP CONSTRAINT fk_cohorts_facilitator_tenant,
  ADD CONSTRAINT fk_cohorts_facilitator_tenant
    FOREIGN KEY (tenant_id, lead_facilitator_id)
    REFERENCES public.personnel (tenant_id, id)
    MATCH SIMPLE ON UPDATE NO ACTION ON DELETE RESTRICT;

-- Post-change validation: require all 4 constraints validated with ON DELETE RESTRICT
DO $post$
DECLARE
  v_cnt int;
  v_nn_m boolean;
  v_nn_c boolean;
BEGIN
  SELECT count(*) INTO v_cnt
  FROM pg_catalog.pg_constraint c
  JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
  JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
  WHERE ns.nspname = 'public' AND c.contype = 'f'
    AND (
      (rel.relname = 'meetings' AND c.conname IN ('fk_meetings_tenant_facilitator','fk_meetings_tenant_cohort','fk_meetings_tenant_session'))
      OR (rel.relname = 'cohorts' AND c.conname = 'fk_cohorts_facilitator_tenant')
    )
    AND c.confdeltype = 'r' AND c.confupdtype = 'a' AND c.confmatchtype = 's'
    AND c.convalidated IS TRUE AND c.condeferrable IS FALSE AND c.condeferred IS FALSE;
  IF v_cnt <> 4 THEN
    RAISE EXCEPTION 'POSTCHECK_FAILED: expected 4 validated RESTRICT FKs, found %', v_cnt;
  END IF;

  SELECT a.attnotnull INTO v_nn_m
  FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'meetings' AND a.attname = 'tenant_id' AND NOT a.attisdropped;
  SELECT a.attnotnull INTO v_nn_c
  FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'cohorts' AND a.attname = 'tenant_id' AND NOT a.attisdropped;
  IF COALESCE(v_nn_m, false) IS NOT TRUE OR COALESCE(v_nn_c, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'POSTCHECK_FAILED: tenant_id nullability changed';
  END IF;
END
$post$;

COMMIT;