-- N791 (Pattern Lab UI spec v1, ADR 0213): Pattern Lab's daily summary is kept as an 'ml_summary' lab
-- artifact, and a series that failed its pass bar has the stage 'not_promoted' (Yong, 2026-12-18: the
-- two v1 LightGBM series, as their reports and the scorecard say).
ALTER TABLE "lab_artifact" DROP CONSTRAINT "lab_artifact_kind";--> statement-breakpoint
ALTER TABLE "ml_model" DROP CONSTRAINT "ml_model_stage";--> statement-breakpoint
ALTER TABLE "lab_artifact" ADD CONSTRAINT "lab_artifact_kind" CHECK ("lab_artifact"."kind" in ('status', 'run_result', 'ml_summary'));--> statement-breakpoint
ALTER TABLE "ml_model" ADD CONSTRAINT "ml_model_stage" CHECK ("ml_model"."stage" in ('experimental', 'promoted', 'not_promoted'));--> statement-breakpoint
UPDATE "ml_model" SET "stage" = 'not_promoted', "updated_at" = now() WHERE "model_key" in ('ml_v1-lgbm-xs5-sp500', 'ml_v1-lgbm-xs5-sp500-noix');
