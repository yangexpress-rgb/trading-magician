CREATE TABLE "lab_event_forward" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"saved_event_id" uuid NOT NULL,
	"symbol" text NOT NULL,
	"day" text NOT NULL,
	"kind" text NOT NULL,
	"move" double precision,
	"engine" text NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lab_event_forward_kind" CHECK ("lab_event_forward"."kind" in ('seen', 'outcome', 'gone'))
);
--> statement-breakpoint
CREATE TABLE "lab_event_forward_pass" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"saved_event_id" uuid NOT NULL,
	"from_day" text NOT NULL,
	"to_day" text NOT NULL,
	"rows" integer NOT NULL,
	"engine" text NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lab_event_lockbox_count" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"saved_event_id" uuid NOT NULL,
	"events" integer NOT NULL,
	"apart" integer NOT NULL,
	"years" integer NOT NULL,
	"engine" text NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lab_event_lockbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"saved_event_id" uuid NOT NULL,
	"family" text NOT NULL,
	"events" integer NOT NULL,
	"opened_by" uuid,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"result" jsonb,
	"error" text,
	"done_at" timestamp with time zone,
	CONSTRAINT "lab_event_lockbox_status" CHECK ("lab_event_lockbox"."status" in ('requested', 'done', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "lab_saved_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"family" text NOT NULL,
	"definition" jsonb NOT NULL,
	"engine" text NOT NULL,
	"saved_by" uuid,
	"saved_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "companion_push" DROP CONSTRAINT "companion_push_kind";--> statement-breakpoint
ALTER TABLE "lab_event_forward" ADD CONSTRAINT "lab_event_forward_saved_event_id_lab_saved_event_id_fk" FOREIGN KEY ("saved_event_id") REFERENCES "public"."lab_saved_event"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_event_forward_pass" ADD CONSTRAINT "lab_event_forward_pass_saved_event_id_lab_saved_event_id_fk" FOREIGN KEY ("saved_event_id") REFERENCES "public"."lab_saved_event"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_event_lockbox_count" ADD CONSTRAINT "lab_event_lockbox_count_saved_event_id_lab_saved_event_id_fk" FOREIGN KEY ("saved_event_id") REFERENCES "public"."lab_saved_event"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_event_lockbox" ADD CONSTRAINT "lab_event_lockbox_saved_event_id_lab_saved_event_id_fk" FOREIGN KEY ("saved_event_id") REFERENCES "public"."lab_saved_event"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_event_lockbox" ADD CONSTRAINT "lab_event_lockbox_opened_by_user_id_fk" FOREIGN KEY ("opened_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_saved_event" ADD CONSTRAINT "lab_saved_event_run_id_lab_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."lab_run"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_saved_event" ADD CONSTRAINT "lab_saved_event_saved_by_user_id_fk" FOREIGN KEY ("saved_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lab_event_forward_idx" ON "lab_event_forward" USING btree ("saved_event_id","day");--> statement-breakpoint
CREATE INDEX "lab_event_forward_pass_idx" ON "lab_event_forward_pass" USING btree ("saved_event_id","made_at");--> statement-breakpoint
CREATE INDEX "lab_event_lockbox_count_idx" ON "lab_event_lockbox_count" USING btree ("saved_event_id","made_at");--> statement-breakpoint
CREATE UNIQUE INDEX "lab_event_lockbox_family_uq" ON "lab_event_lockbox" USING btree (md5("family"));--> statement-breakpoint
CREATE UNIQUE INDEX "lab_saved_event_run_uq" ON "lab_saved_event" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "lab_saved_event_family_idx" ON "lab_saved_event" USING btree (md5("family"));--> statement-breakpoint
ALTER TABLE "companion_push" ADD CONSTRAINT "companion_push_kind" CHECK ("companion_push"."kind" in ('ml_run', 'ml_evaluation', 'ml_report', 'pattern_scan_result', 'pattern_decay', 'factor_coverage_report', 'study_register', 'study_results', 'lab_status', 'lab_run_state', 'lab_run_result', 'lab_lockbox_result', 'index_outlook_snapshot', 'index_outlook_outcome', 'market_store_coverage', 'lab_event_update'));--> statement-breakpoint
-- Saved events of "After an event I choose" (design v3 §6 and §7, N974, ADR 0248): frozen with
-- the server's time, never changed or removed; the ML host's answers are only added.
CREATE FUNCTION lab_event_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are never changed or removed', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER lab_saved_event_guard BEFORE UPDATE OR DELETE ON lab_saved_event
  FOR EACH ROW EXECUTE FUNCTION lab_event_append_only();
--> statement-breakpoint
CREATE TRIGGER lab_event_lockbox_count_guard BEFORE UPDATE OR DELETE ON lab_event_lockbox_count
  FOR EACH ROW EXECUTE FUNCTION lab_event_append_only();
--> statement-breakpoint
CREATE TRIGGER lab_event_forward_guard BEFORE UPDATE OR DELETE ON lab_event_forward
  FOR EACH ROW EXECUTE FUNCTION lab_event_append_only();
--> statement-breakpoint
CREATE TRIGGER lab_event_forward_pass_guard BEFORE UPDATE OR DELETE ON lab_event_forward_pass
  FOR EACH ROW EXECUTE FUNCTION lab_event_append_only();
--> statement-breakpoint
-- A family's lockbox opening is recorded once and answered once.
CREATE FUNCTION lab_event_lockbox_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a lockbox opening is never removed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.saved_event_id IS DISTINCT FROM OLD.saved_event_id
     OR NEW.family IS DISTINCT FROM OLD.family OR NEW.events IS DISTINCT FROM OLD.events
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
CREATE TRIGGER lab_event_lockbox_guard BEFORE UPDATE OR DELETE ON lab_event_lockbox
  FOR EACH ROW EXECUTE FUNCTION lab_event_lockbox_guard();
--> statement-breakpoint
CREATE FUNCTION lab_save_event(p_run uuid, p_family text, p_definition jsonb, p_engine text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user uuid := app_current_user_id();
  v_id uuid;
BEGIN
  IF v_user IS NULL OR NOT is_platform_admin() THEN
    RAISE EXCEPTION 'only an admin can save an event' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM lab_run WHERE id = p_run AND status = 'done') THEN
    RAISE EXCEPTION 'only a finished run''s event can be saved' USING ERRCODE = 'check_violation';
  END IF;
  SELECT id INTO v_id FROM lab_saved_event WHERE run_id = p_run;
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;
  INSERT INTO lab_saved_event (run_id, family, definition, engine, saved_by)
  VALUES (p_run, p_family, p_definition, p_engine, v_user) RETURNING id INTO v_id;
  RETURN v_id;
END
$$;
--> statement-breakpoint
CREATE FUNCTION lab_open_event_lockbox(p_saved uuid, p_min integer) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user uuid := app_current_user_id();
  v_family text;
  v_events integer;
  v_id uuid;
BEGIN
  IF v_user IS NULL OR NOT is_platform_admin() THEN
    RAISE EXCEPTION 'only an admin can open the lockbox' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT family INTO v_family FROM lab_saved_event WHERE id = p_saved;
  IF v_family IS NULL THEN
    RAISE EXCEPTION 'that saved event does not exist' USING ERRCODE = 'check_violation';
  END IF;
  -- The design's floor is 30; a caller can ask for more, never fewer.
  SELECT events INTO v_events FROM lab_event_lockbox_count
   WHERE saved_event_id = p_saved ORDER BY made_at DESC, received_at DESC LIMIT 1;
  IF v_events IS NULL OR v_events < greatest(p_min, 30) THEN
    RAISE EXCEPTION 'the lockbox stays closed while it holds fewer than 30 events' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM lab_event_lockbox WHERE md5(family) = md5(v_family)) THEN
    RAISE EXCEPTION 'this family''s lockbox has already been opened' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO lab_event_lockbox (saved_event_id, family, events, opened_by)
  VALUES (p_saved, v_family, v_events, v_user) RETURNING id INTO v_id;
  RETURN v_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION lab_save_event(uuid, text, jsonb, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION lab_open_event_lockbox(uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lab_save_event(uuid, text, jsonb, text) TO tm_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lab_open_event_lockbox(uuid, integer) TO tm_app;
--> statement-breakpoint
GRANT SELECT ON TABLE lab_saved_event, lab_event_lockbox_count, lab_event_lockbox, lab_event_forward, lab_event_forward_pass TO tm_app;
--> statement-breakpoint
GRANT SELECT ON TABLE lab_saved_event TO tm_secrets;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE lab_event_lockbox_count, lab_event_forward, lab_event_forward_pass TO tm_secrets;
--> statement-breakpoint
GRANT SELECT, UPDATE (status, result, error, done_at) ON TABLE lab_event_lockbox TO tm_secrets;
