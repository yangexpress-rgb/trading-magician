-- N667 (ADR 0184): a person's Pause of a run. paused_by and paused_at are set only by a
-- hand pause, which never resumes on its own; the app's own pauses leave them null.
ALTER TABLE "strategy_runtime" ADD COLUMN "paused_by" uuid;--> statement-breakpoint
ALTER TABLE "strategy_runtime" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "strategy_runtime" ADD CONSTRAINT "strategy_runtime_paused_by" CHECK ("strategy_runtime"."paused_by" is null or ("strategy_runtime"."status" = 'paused' and "strategy_runtime"."paused_at" is not null));
