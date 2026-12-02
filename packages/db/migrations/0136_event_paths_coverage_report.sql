-- The cloud stops reading its copy of the factor store while research runs on
-- the Local Companion (N496, ADR 0143). Each pattern occurrence keeps its own
-- event-study path; the companion's coverage report gets a one-row home and a
-- push kind of its own.
CREATE TABLE "factor_coverage_report" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"report" jsonb NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "factor_coverage_report_one" CHECK ("factor_coverage_report"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "companion_push" DROP CONSTRAINT "companion_push_kind";--> statement-breakpoint
ALTER TABLE "pattern_occurrence" ADD COLUMN "path" real[];--> statement-breakpoint
ALTER TABLE "companion_push" ADD CONSTRAINT "companion_push_kind" CHECK ("companion_push"."kind" in ('ml_run', 'ml_evaluation', 'ml_report', 'pattern_scan_result', 'pattern_decay', 'factor_coverage_report'));--> statement-breakpoint
GRANT SELECT ON "factor_coverage_report" TO tm_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "factor_coverage_report" TO tm_secrets;--> statement-breakpoint
GRANT UPDATE ("path") ON "pattern_occurrence" TO tm_secrets;
