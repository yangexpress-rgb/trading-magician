-- Pattern Lab run results (P1c/P1d, N747, ADR 0209): the ML host's result for a
-- discovery run is kept as a lab artifact, never rewritten, beside its status reports.
ALTER TABLE "lab_artifact" DROP CONSTRAINT "lab_artifact_kind";
--> statement-breakpoint
ALTER TABLE "lab_artifact" ADD CONSTRAINT "lab_artifact_kind" CHECK ("lab_artifact"."kind" in ('status', 'run_result'));
--> statement-breakpoint
CREATE INDEX "lab_artifact_run_idx" ON "lab_artifact" ((payload->>'runId')) WHERE kind = 'run_result';
