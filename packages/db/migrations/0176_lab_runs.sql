CREATE TABLE "lab_objective" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"definition" jsonb NOT NULL,
	"search_from" date NOT NULL,
	"search_to" date NOT NULL,
	"lockbox_from" date NOT NULL,
	"lockbox_to" date NOT NULL,
	"committed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "lab_objective_periods" CHECK ("lab_objective"."search_from" < "lab_objective"."search_to" and "lab_objective"."search_to" < "lab_objective"."lockbox_from" and "lab_objective"."lockbox_from" <= "lab_objective"."lockbox_to")
);
--> statement-breakpoint
CREATE TABLE "lab_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_no" integer NOT NULL,
	"objective_id" uuid NOT NULL,
	"requested_by" uuid,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seed" integer NOT NULL,
	"trial_cap" integer NOT NULL,
	"max_conditions" smallint NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"stage" text,
	"progress" jsonb,
	"message" text,
	"error" text,
	"host_connection_id" uuid,
	"received_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"state_at" timestamp with time zone,
	"cancelled_by" uuid,
	CONSTRAINT "lab_run_status" CHECK ("lab_run"."status" in ('requested', 'received', 'running', 'done', 'failed', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "companion_fetch" DROP CONSTRAINT "companion_fetch_kind";--> statement-breakpoint
ALTER TABLE "companion_push" DROP CONSTRAINT "companion_push_kind";--> statement-breakpoint
ALTER TABLE "lab_objective" ADD CONSTRAINT "lab_objective_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_run" ADD CONSTRAINT "lab_run_objective_id_lab_objective_id_fk" FOREIGN KEY ("objective_id") REFERENCES "public"."lab_objective"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_run" ADD CONSTRAINT "lab_run_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_run" ADD CONSTRAINT "lab_run_host_connection_id_agent_connection_id_fk" FOREIGN KEY ("host_connection_id") REFERENCES "public"."agent_connection"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_run" ADD CONSTRAINT "lab_run_cancelled_by_user_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "lab_run_no_uq" ON "lab_run" USING btree ("run_no");--> statement-breakpoint
CREATE INDEX "lab_run_status_idx" ON "lab_run" USING btree ("status","requested_at");--> statement-breakpoint
ALTER TABLE "companion_fetch" ADD CONSTRAINT "companion_fetch_kind" CHECK ("companion_fetch"."kind" in ('members', 'bars', 'filings', 'events', 'pattern_members', 'option_signals', 'pattern_scan', 'pattern_decay_due', 'research_export', 'trackb_sip', 'lab_runs', 'lab_symbol_bars'));--> statement-breakpoint
ALTER TABLE "companion_push" ADD CONSTRAINT "companion_push_kind" CHECK ("companion_push"."kind" in ('ml_run', 'ml_evaluation', 'ml_report', 'pattern_scan_result', 'pattern_decay', 'factor_coverage_report', 'study_register', 'study_results', 'lab_status', 'lab_run_state'));--> statement-breakpoint
-- Pattern Lab P1 (N744, ADR 0208). The objective row is the lockbox
-- commitment: written once, with the server's time, and never changed or
-- removed, so a run can show that its lockbox was fixed before it started.
CREATE FUNCTION lab_objective_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  -- Only a deleted account's name is let go (created_by set null); nothing else moves.
  IF TG_OP = 'UPDATE' AND NEW.created_by IS NULL
     AND (NEW.id, NEW.definition, NEW.search_from, NEW.search_to, NEW.lockbox_from,
          NEW.lockbox_to, NEW.committed_at)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.definition, OLD.search_from, OLD.search_to, OLD.lockbox_from,
          OLD.lockbox_to, OLD.committed_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a Pattern Lab objective and its lockbox are never changed or removed'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER lab_objective_guard BEFORE UPDATE OR DELETE ON lab_objective
  FOR EACH ROW EXECUTE FUNCTION lab_objective_guard();
--> statement-breakpoint
-- The commitment time is the server's, whatever the caller sends.
CREATE FUNCTION lab_objective_stamp() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.committed_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER lab_objective_stamp BEFORE INSERT ON lab_objective
  FOR EACH ROW EXECUTE FUNCTION lab_objective_stamp();
--> statement-breakpoint
-- An admin asks for a run (O318: admins only at first): the objective and its
-- lockbox are committed, then the run is queued, in one statement.
CREATE FUNCTION lab_request_run(
  p_definition jsonb, p_search_from date, p_search_to date,
  p_lockbox_from date, p_lockbox_to date,
  p_seed integer, p_trial_cap integer, p_max_conditions smallint
) RETURNS TABLE (run_id uuid, run_no integer, objective_id uuid, committed_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user uuid := app_current_user_id();
  v_objective uuid;
  v_committed timestamptz;
  v_no integer;
  v_run uuid;
BEGIN
  IF v_user IS NULL OR NOT is_platform_admin() THEN
    RAISE EXCEPTION 'only an admin can start a discovery run' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO lab_objective (definition, search_from, search_to, lockbox_from, lockbox_to, created_by)
  VALUES (p_definition, p_search_from, p_search_to, p_lockbox_from, p_lockbox_to, v_user)
  RETURNING id, lab_objective.committed_at INTO v_objective, v_committed;
  LOCK TABLE lab_run IN SHARE ROW EXCLUSIVE MODE;
  SELECT coalesce(max(r.run_no), 0) + 1 INTO v_no FROM lab_run AS r;
  INSERT INTO lab_run (run_no, objective_id, requested_by, seed, trial_cap, max_conditions)
  VALUES (v_no, v_objective, v_user, p_seed, p_trial_cap, p_max_conditions)
  RETURNING id INTO v_run;
  RETURN QUERY SELECT v_run, v_no, v_objective, v_committed;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION lab_request_run(jsonb, date, date, date, date, integer, integer, smallint) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lab_request_run(jsonb, date, date, date, date, integer, integer, smallint) TO tm_app;
--> statement-breakpoint
-- An admin cancels a run that hasn't finished; the host learns it on its next check-in.
CREATE FUNCTION lab_cancel_run(p_run uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user uuid := app_current_user_id();
  v_n integer;
BEGIN
  IF v_user IS NULL OR NOT is_platform_admin() THEN
    RAISE EXCEPTION 'only an admin can cancel a discovery run' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE lab_run SET status = 'cancelled', finished_at = now(), cancelled_by = v_user
   WHERE id = p_run AND status IN ('requested', 'received', 'running');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION lab_cancel_run(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lab_cancel_run(uuid) TO tm_app;
--> statement-breakpoint
-- Everyone signed in reads runs and objectives (O318); only the functions above write them from the app.
GRANT SELECT ON TABLE lab_objective TO tm_app;
--> statement-breakpoint
GRANT SELECT ON TABLE lab_run TO tm_app;
--> statement-breakpoint
-- The worker hands runs to the ML host and records what the host reports.
GRANT SELECT ON TABLE lab_objective TO tm_secrets;
--> statement-breakpoint
GRANT SELECT, UPDATE (status, stage, progress, message, error, host_connection_id, received_at,
  started_at, finished_at, state_at) ON TABLE lab_run TO tm_secrets;
