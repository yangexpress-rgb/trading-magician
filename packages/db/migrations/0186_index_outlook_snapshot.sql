CREATE TABLE "index_outlook_outcome" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"day" date NOT NULL,
	"index_id" text NOT NULL,
	"cc" double precision NOT NULL,
	"co" double precision,
	"oc" double precision,
	"rebuilt_close" boolean DEFAULT false NOT NULL,
	"code_version" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "index_outlook_outcome_index" CHECK ("index_outlook_outcome"."index_id" in ('spx', 'ndx'))
);
--> statement-breakpoint
CREATE TABLE "index_outlook_snapshot" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"day" date NOT NULL,
	"snapshot" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"frozen_at" timestamp with time zone NOT NULL,
	"version" text NOT NULL,
	"code_version" text NOT NULL,
	"indexes" jsonb NOT NULL,
	CONSTRAINT "index_outlook_snapshot_kind" CHECK ("index_outlook_snapshot"."snapshot" in ('close', 'preopen'))
);
--> statement-breakpoint
ALTER TABLE "companion_push" DROP CONSTRAINT "companion_push_kind";--> statement-breakpoint
DROP INDEX "index_outlook_call_day_uq";--> statement-breakpoint
CREATE UNIQUE INDEX "index_outlook_outcome_day_uq" ON "index_outlook_outcome" USING btree ("day","index_id");--> statement-breakpoint
CREATE UNIQUE INDEX "index_outlook_snapshot_day_uq" ON "index_outlook_snapshot" USING btree ("day","snapshot");--> statement-breakpoint
CREATE INDEX "index_outlook_call_day_idx" ON "index_outlook_call" USING btree ("day","index_id","entered_at");--> statement-breakpoint
ALTER TABLE "companion_push" ADD CONSTRAINT "companion_push_kind" CHECK ("companion_push"."kind" in ('ml_run', 'ml_evaluation', 'ml_report', 'pattern_scan_result', 'pattern_decay', 'factor_coverage_report', 'study_register', 'study_results', 'lab_status', 'lab_run_state', 'lab_run_result', 'lab_lockbox_result', 'index_outlook_snapshot', 'index_outlook_outcome'));
--> statement-breakpoint
-- Daily index outlook, frozen snapshots and outcomes (ML spec v1.4 §4 and §9, N794, ADR 0215).
-- A snapshot is kept exactly as it arrived: nothing changes or removes one.
CREATE FUNCTION index_outlook_snapshot_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'an outlook snapshot is frozen once received'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER index_outlook_snapshot_guard BEFORE UPDATE OR DELETE ON index_outlook_snapshot
  FOR EACH ROW EXECUTE FUNCTION index_outlook_snapshot_guard();
--> statement-breakpoint
-- An outcome is written once. One made from the rebuilt close may be replaced
-- once, by the official close for the same session and index.
CREATE FUNCTION index_outlook_outcome_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.rebuilt_close AND NOT NEW.rebuilt_close
     AND (NEW.id, NEW.day, NEW.index_id) IS NOT DISTINCT FROM (OLD.id, OLD.day, OLD.index_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'an outlook outcome is final once the official close is in'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER index_outlook_outcome_guard BEFORE UPDATE OR DELETE ON index_outlook_outcome
  FOR EACH ROW EXECUTE FUNCTION index_outlook_outcome_guard();
--> statement-breakpoint
-- Everyone signed in reads them on the card; the worker stores what the ML host sends.
GRANT SELECT ON TABLE index_outlook_snapshot, index_outlook_outcome TO tm_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE index_outlook_snapshot TO tm_secrets;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE index_outlook_outcome TO tm_secrets;
--> statement-breakpoint
-- The owner's call may be replaced until the 09:30 open (N794): each entry is a
-- row of its own with the server's time, the stamp trigger still refuses one at
-- or after the open, the guard still refuses changes and deletes, and the last
-- entry for a session and index is the one scored.
COMMENT ON TABLE index_outlook_call IS
  'Append-only: every entry of the owner''s pre-open call; the last one per (day, index_id) is scored';
