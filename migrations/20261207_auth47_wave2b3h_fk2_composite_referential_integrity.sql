-- ==============================================================================
-- CLASPTEK AUTH-47 — Wave 2B-3D.3H.11C.FK-2
-- Forward Migration: Remaining Composite Foreign-Key Referential Integrity (ON DELETE RESTRICT)
-- Scope: 5 behaviourally confirmed composite ON DELETE SET NULL defects (FK2-01..FK2-05)
-- Authorized cumulative deployment sequence:
--   Option B (20261202) -> M1 (20261203) -> FK-1 (20261207) -> FK-2 (20261207) -> Companion (20261206)
-- ==============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $pre$
DECLARE
  v_rec record;
  v_ok_cnt int := 0;
  v_nn_enr boolean;
  v_nn_fr_tid boolean;
  v_nn_fr_coh boolean;
  v_nn_stu boolean;
BEGIN
  SELECT a.attnotnull INTO v_nn_enr    FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='enrolments' AND a.attname='tenant_id' AND NOT a.attisdropped;
  SELECT a.attnotnull INTO v_nn_fr_tid FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='facilitator_reports' AND a.attname='tenant_id' AND NOT a.attisdropped;
  SELECT a.attnotnull INTO v_nn_fr_coh FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='facilitator_reports' AND a.attname='cohort_id' AND NOT a.attisdropped;
  SELECT a.attnotnull INTO v_nn_stu    FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='students' AND a.attname='tenant_id' AND NOT a.attisdropped;
  IF COALESCE(v_nn_enr,false) IS NOT TRUE OR COALESCE(v_nn_fr_tid,false) IS NOT TRUE OR COALESCE(v_nn_fr_coh,false) IS NOT TRUE OR COALESCE(v_nn_stu,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'PRECONDITION_FAILED: mandatory NOT NULL column check failed';
  END IF;

  FOR v_rec IN
    SELECT rel.relname::text AS tbl, c.conname::text AS conname,
           c.confdeltype::text AS deltype, c.confupdtype::text AS updtype, c.confmatchtype::text AS matchtype,
           c.confdelsetcols, c.convalidated, c.condeferrable, c.condeferred,
           pg_catalog.pg_get_constraintdef(c.oid, true) AS condef
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public' AND c.contype = 'f'
      AND (
        (rel.relname = 'enrolments' AND c.conname IN ('fk_enrolments_customer_tenant','fk_enrolments_enquiry_tenant','fk_enrolments_invoice_tenant'))
        OR (rel.relname = 'facilitator_reports' AND c.conname = 'fk_facilitator_reports_session_cohort')
        OR (rel.relname = 'students' AND c.conname = 'fk_students_customer_tenant')
      )
  LOOP
    IF v_rec.deltype <> 'n' OR v_rec.updtype <> 'a' OR v_rec.matchtype <> 's'
       OR v_rec.confdelsetcols IS NOT NULL OR v_rec.convalidated IS NOT TRUE
       OR v_rec.condeferrable IS NOT FALSE OR v_rec.condeferred IS NOT FALSE THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: unexpected properties on %.%: %', v_rec.tbl, v_rec.conname, v_rec.condef;
    END IF;
    IF v_rec.conname = 'fk_enrolments_customer_tenant' AND v_rec.condef <> 'FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id) ON DELETE SET NULL' THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: drift on %: %', v_rec.conname, v_rec.condef;
    END IF;
    IF v_rec.conname = 'fk_enrolments_enquiry_tenant' AND v_rec.condef <> 'FOREIGN KEY (tenant_id, enquiry_id) REFERENCES enquiries(tenant_id, id) ON DELETE SET NULL' THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: drift on %: %', v_rec.conname, v_rec.condef;
    END IF;
    IF v_rec.conname = 'fk_enrolments_invoice_tenant' AND v_rec.condef <> 'FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id) ON DELETE SET NULL' THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: drift on %: %', v_rec.conname, v_rec.condef;
    END IF;
    IF v_rec.conname = 'fk_facilitator_reports_session_cohort' AND v_rec.condef <> 'FOREIGN KEY (tenant_id, session_id, cohort_id) REFERENCES training_sessions(tenant_id, id, cohort_id) ON DELETE SET NULL' THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: drift on %: %', v_rec.conname, v_rec.condef;
    END IF;
    IF v_rec.conname = 'fk_students_customer_tenant' AND v_rec.condef <> 'FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id) ON DELETE SET NULL' THEN
      RAISE EXCEPTION 'PRECONDITION_FAILED: drift on %: %', v_rec.conname, v_rec.condef;
    END IF;
    v_ok_cnt := v_ok_cnt + 1;
  END LOOP;
  IF v_ok_cnt <> 5 THEN
    RAISE EXCEPTION 'PRECONDITION_FAILED: expected 5 FK-2 target constraints, found %', v_ok_cnt;
  END IF;
END
$pre$;

ALTER TABLE public.enrolments
  DROP CONSTRAINT fk_enrolments_customer_tenant,
  ADD CONSTRAINT fk_enrolments_customer_tenant
    FOREIGN KEY (tenant_id, customer_id)
    REFERENCES public.customers (tenant_id, id)
    MATCH SIMPLE ON UPDATE NO ACTION ON DELETE RESTRICT,
  DROP CONSTRAINT fk_enrolments_enquiry_tenant,
  ADD CONSTRAINT fk_enrolments_enquiry_tenant
    FOREIGN KEY (tenant_id, enquiry_id)
    REFERENCES public.enquiries (tenant_id, id)
    MATCH SIMPLE ON UPDATE NO ACTION ON DELETE RESTRICT,
  DROP CONSTRAINT fk_enrolments_invoice_tenant,
  ADD CONSTRAINT fk_enrolments_invoice_tenant
    FOREIGN KEY (tenant_id, invoice_id)
    REFERENCES public.invoices (tenant_id, id)
    MATCH SIMPLE ON UPDATE NO ACTION ON DELETE RESTRICT;

ALTER TABLE public.facilitator_reports
  DROP CONSTRAINT fk_facilitator_reports_session_cohort,
  ADD CONSTRAINT fk_facilitator_reports_session_cohort
    FOREIGN KEY (tenant_id, session_id, cohort_id)
    REFERENCES public.training_sessions (tenant_id, id, cohort_id)
    MATCH SIMPLE ON UPDATE NO ACTION ON DELETE RESTRICT;

ALTER TABLE public.students
  DROP CONSTRAINT fk_students_customer_tenant,
  ADD CONSTRAINT fk_students_customer_tenant
    FOREIGN KEY (tenant_id, customer_id)
    REFERENCES public.customers (tenant_id, id)
    MATCH SIMPLE ON UPDATE NO ACTION ON DELETE RESTRICT;

DO $post$
DECLARE
  v_cnt int;
BEGIN
  SELECT count(*) INTO v_cnt
  FROM pg_catalog.pg_constraint c
  JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
  JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
  WHERE ns.nspname = 'public' AND c.contype = 'f'
    AND (
      (rel.relname = 'enrolments' AND c.conname IN ('fk_enrolments_customer_tenant','fk_enrolments_enquiry_tenant','fk_enrolments_invoice_tenant'))
      OR (rel.relname = 'facilitator_reports' AND c.conname = 'fk_facilitator_reports_session_cohort')
      OR (rel.relname = 'students' AND c.conname = 'fk_students_customer_tenant')
    )
    AND c.confdeltype = 'r' AND c.confupdtype = 'a' AND c.confmatchtype = 's'
    AND c.convalidated IS TRUE AND c.condeferrable IS FALSE AND c.condeferred IS FALSE;
  IF v_cnt <> 5 THEN
    RAISE EXCEPTION 'POSTCHECK_FAILED: expected 5 validated RESTRICT FK-2 constraints, found %', v_cnt;
  END IF;
END
$post$;

COMMIT;