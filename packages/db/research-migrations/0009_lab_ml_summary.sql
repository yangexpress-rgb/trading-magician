-- Pattern Lab's daily summary (UI spec v1, N791, ADR 0213): the ML host's market regime and rule
-- signals for the latest session, kept as an 'ml_summary' artifact (one per session it describes).
ALTER TABLE "lab_artifact" DROP CONSTRAINT "lab_artifact_kind";
--> statement-breakpoint
ALTER TABLE "lab_artifact" ADD CONSTRAINT "lab_artifact_kind" CHECK ("lab_artifact"."kind" in ('status', 'run_result', 'ml_summary'));
--> statement-breakpoint
CREATE INDEX "lab_artifact_summary_day_idx" ON "lab_artifact" ((payload->>'asOf')) WHERE kind = 'ml_summary';
