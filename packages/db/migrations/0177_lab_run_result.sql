CREATE TABLE "lab_lockbox_opening" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"candidate_key" text NOT NULL,
	"candidate" jsonb NOT NULL,
	"opened_by" uuid,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"result" jsonb,
	"error" text,
	"done_at" timestamp with time zone,
	CONSTRAINT "lab_lockbox_opening_status" CHECK ("lab_lockbox_opening"."status" in ('requested', 'done', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "companion_push" DROP CONSTRAINT "companion_push_kind";--> statement-breakpoint
ALTER TABLE "lab_artifact" DROP CONSTRAINT "lab_artifact_kind";--> statement-breakpoint
ALTER TABLE "lab_lockbox_opening" ADD CONSTRAINT "lab_lockbox_opening_run_id_lab_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."lab_run"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_lockbox_opening" ADD CONSTRAINT "lab_lockbox_opening_opened_by_user_id_fk" FOREIGN KEY ("opened_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "lab_lockbox_opening_uq" ON "lab_lockbox_opening" USING btree ("run_id","candidate_key");--> statement-breakpoint
ALTER TABLE "companion_push" ADD CONSTRAINT "companion_push_kind" CHECK ("companion_push"."kind" in ('ml_run', 'ml_evaluation', 'ml_report', 'pattern_scan_result', 'pattern_decay', 'factor_coverage_report', 'study_register', 'study_results', 'lab_status', 'lab_run_state', 'lab_run_result', 'lab_lockbox_result'));--> statement-breakpoint
ALTER TABLE "lab_artifact" ADD CONSTRAINT "lab_artifact_kind" CHECK ("lab_artifact"."kind" in ('status', 'run_result'));--> statement-breakpoint
CREATE INDEX "lab_artifact_run_idx" ON "lab_artifact" ((payload->>'runId')) WHERE kind = 'run_result';
--> statement-breakpoint
-- A lockbox opening is recorded once and answered once (V2, N748, ADR 0209).
CREATE FUNCTION lab_lockbox_opening_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a lockbox opening is never removed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.candidate_key IS DISTINCT FROM OLD.candidate_key OR NEW.candidate IS DISTINCT FROM OLD.candidate
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
     OR (NEW.opened_by IS DISTINCT FROM OLD.opened_by AND NEW.opened_by IS NOT NULL) THEN
    RAISE EXCEPTION 'a lockbox opening is never changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status <> 'requested' AND (NEW.status IS DISTINCT FROM OLD.status
     OR NEW.result IS DISTINCT FROM OLD.result OR NEW.error IS DISTINCT FROM OLD.error) THEN
    RAISE EXCEPTION 'a lockbox result is never rewritten' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER lab_lockbox_opening_guard BEFORE UPDATE OR DELETE ON lab_lockbox_opening
  FOR EACH ROW EXECUTE FUNCTION lab_lockbox_opening_guard();
--> statement-breakpoint
CREATE FUNCTION lab_open_lockbox(p_run uuid, p_key text, p_candidate jsonb) RETURNS uuid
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
  IF EXISTS (SELECT 1 FROM lab_lockbox_opening WHERE run_id = p_run AND candidate_key = p_key) THEN
    RAISE EXCEPTION 'this candidate''s lockbox has already been opened' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO lab_lockbox_opening (run_id, candidate_key, candidate, opened_by)
  VALUES (p_run, p_key, p_candidate, v_user) RETURNING id INTO v_id;
  RETURN v_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION lab_open_lockbox(uuid, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lab_open_lockbox(uuid, text, jsonb) TO tm_app;
--> statement-breakpoint
GRANT SELECT ON TABLE lab_lockbox_opening TO tm_app;
--> statement-breakpoint
GRANT SELECT, UPDATE (status, result, error, done_at) ON TABLE lab_lockbox_opening TO tm_secrets;
