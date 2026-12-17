-- Pattern Lab artifacts (requirements v0.1, N740, ADR 0205): every versioned
-- output the ML host pushes, kept as sent so the Pattern Lab page works with
-- the host asleep. Cloud-resident only: never part of the companion's data move.
CREATE TABLE "lab_artifact" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"source" text NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "lab_artifact_kind" CHECK ("lab_artifact"."kind" in ('status'))
);
--> statement-breakpoint
CREATE INDEX "lab_artifact_kind_idx" ON "lab_artifact" USING btree ("kind","made_at");
--> statement-breakpoint
CREATE FUNCTION lab_artifact_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a Pattern Lab artifact is never rewritten'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER lab_artifact_guard BEFORE UPDATE ON lab_artifact
  FOR EACH ROW EXECUTE FUNCTION lab_artifact_guard();
--> statement-breakpoint
GRANT SELECT ON TABLE lab_artifact TO tm_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE lab_artifact TO tm_secrets;
