ALTER TABLE "lab_run" ADD COLUMN "benchmark_of" uuid;--> statement-breakpoint
ALTER TABLE "lab_run" ADD CONSTRAINT "lab_run_benchmark_of_lab_run_id_fk" FOREIGN KEY ("benchmark_of") REFERENCES "public"."lab_run"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- An admin repeats a finished discovery run to time or check the ML host (N807, ADR 0220):
-- the same objective row, so no new lockbox is committed, and the same seed and search size.
CREATE FUNCTION lab_request_benchmark(p_run uuid)
  RETURNS TABLE (run_id uuid, run_no integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user uuid := app_current_user_id();
  v_source lab_run;
  v_no integer;
  v_run uuid;
BEGIN
  IF v_user IS NULL OR NOT is_platform_admin() THEN
    RAISE EXCEPTION 'only an admin can start a benchmark' USING ERRCODE = 'insufficient_privilege';
  END IF;
  LOCK TABLE lab_run IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO v_source FROM lab_run AS r WHERE r.id = p_run;
  IF NOT FOUND OR v_source.status <> 'done' OR v_source.benchmark_of IS NOT NULL THEN
    RAISE EXCEPTION 'only a finished discovery run can be repeated as a benchmark'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM lab_run AS r WHERE r.benchmark_of = p_run
               AND r.status IN ('requested', 'received', 'running')) THEN
    RAISE EXCEPTION 'a benchmark of this run is already waiting or running'
      USING ERRCODE = 'unique_violation';
  END IF;
  SELECT max(r.run_no) + 1 INTO v_no FROM lab_run AS r;
  INSERT INTO lab_run (run_no, objective_id, requested_by, seed, trial_cap, max_conditions, benchmark_of)
  VALUES (v_no, v_source.objective_id, v_user, v_source.seed, v_source.trial_cap,
          v_source.max_conditions, p_run)
  RETURNING id INTO v_run;
  RETURN QUERY SELECT v_run, v_no;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION lab_request_benchmark(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lab_request_benchmark(uuid) TO tm_app;
--> statement-breakpoint
-- As in 0177, and a benchmark never opens the lockbox: only the run it repeats can.
CREATE OR REPLACE FUNCTION lab_open_lockbox(p_run uuid, p_key text, p_candidate jsonb) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user uuid := app_current_user_id();
  v_id uuid;
BEGIN
  IF v_user IS NULL OR NOT is_platform_admin() THEN
    RAISE EXCEPTION 'only an admin can open the lockbox' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM lab_run WHERE id = p_run AND status = 'done') THEN
    RAISE EXCEPTION 'the lockbox opens only for a finished run' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM lab_run WHERE id = p_run AND benchmark_of IS NOT NULL) THEN
    RAISE EXCEPTION 'a benchmark never opens the lockbox' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM lab_lockbox_opening WHERE run_id = p_run AND candidate_key = p_key) THEN
    RAISE EXCEPTION 'this candidate''s lockbox has already been opened' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO lab_lockbox_opening (run_id, candidate_key, candidate, opened_by)
  VALUES (p_run, p_key, p_candidate, v_user) RETURNING id INTO v_id;
  RETURN v_id;
END
$$;
