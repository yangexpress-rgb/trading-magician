-- Study records (brief v0.2, N568, ADR 0156): one permanent record per
-- hypothesis test, written only by the two companion uploads.
CREATE TABLE "study" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" integer NOT NULL,
	"key" text NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'registered' NOT NULL,
	"registration" jsonb NOT NULL,
	"bar" jsonb NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "study_number_uq" UNIQUE("number"),
	CONSTRAINT "study_key_uq" UNIQUE("key"),
	CONSTRAINT "study_status" CHECK ("study"."status" in ('registered', 'running', 'completed', 'not_run'))
);
--> statement-breakpoint
CREATE TABLE "study_result" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"study_id" uuid NOT NULL,
	"payload" jsonb NOT NULL,
	"verdict" text,
	"source" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "study_result_verdict" CHECK ("study_result"."verdict" is null or "study_result"."verdict" in ('met', 'not_met'))
);
--> statement-breakpoint
ALTER TABLE "companion_push" DROP CONSTRAINT "companion_push_kind";--> statement-breakpoint
ALTER TABLE "study_result" ADD CONSTRAINT "study_result_study_id_study_id_fk" FOREIGN KEY ("study_id") REFERENCES "public"."study"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "study_result_study_idx" ON "study_result" USING btree ("study_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "study_result_current_uq" ON "study_result" USING btree ("study_id") WHERE "study_result"."superseded_at" is null;--> statement-breakpoint
ALTER TABLE "companion_push" ADD CONSTRAINT "companion_push_kind" CHECK ("companion_push"."kind" in ('ml_run', 'ml_evaluation', 'ml_report', 'pattern_scan_result', 'pattern_decay', 'factor_coverage_report', 'study_register', 'study_results'));
--> statement-breakpoint
-- A study's registration is locked the moment the cloud accepts it (brief v0.2
-- §6.1): its number, key, hypothesis, test, bar and registration time are never
-- rewritten, and a finished study never goes back to Registered or Running.
CREATE FUNCTION study_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.number IS DISTINCT FROM OLD.number OR NEW.key IS DISTINCT FROM OLD.key
     OR NEW.title IS DISTINCT FROM OLD.title
     OR NEW.registration IS DISTINCT FROM OLD.registration OR NEW.bar IS DISTINCT FROM OLD.bar
     OR NEW.registered_at IS DISTINCT FROM OLD.registered_at OR NEW.source IS DISTINCT FROM OLD.source THEN
    RAISE EXCEPTION 'a study''s registration and pass bar are locked'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status IN ('completed', 'not_run') AND NEW.status IN ('registered', 'running') THEN
    RAISE EXCEPTION 'a finished study does not go back to %', NEW.status
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER study_guard BEFORE UPDATE ON study
  FOR EACH ROW EXECUTE FUNCTION study_guard();
--> statement-breakpoint
-- A results upload is written once; a later one only marks it superseded.
CREATE FUNCTION study_result_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payload IS DISTINCT FROM OLD.payload OR NEW.verdict IS DISTINCT FROM OLD.verdict
     OR NEW.study_id IS DISTINCT FROM OLD.study_id OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR (OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at) THEN
    RAISE EXCEPTION 'a study''s results are never rewritten'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER study_result_guard BEFORE UPDATE ON study_result
  FOR EACH ROW EXECUTE FUNCTION study_result_guard();
--> statement-breakpoint
GRANT SELECT ON TABLE study TO tm_app;
--> statement-breakpoint
GRANT SELECT ON TABLE study_result TO tm_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE study TO tm_secrets;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE study_result TO tm_secrets;
