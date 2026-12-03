-- Indices strip (ADR 0146): per index, Cboe's last delayed quote and its daily figures,
-- one row each, replaced in place by the worker; the app only reads them.
CREATE TABLE "index_snapshot" (
	"symbol" text PRIMARY KEY NOT NULL,
	"snapshot" jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event_scan_state" DROP CONSTRAINT "event_scan_state_job";--> statement-breakpoint
ALTER TABLE "event_scan_state" ADD CONSTRAINT "event_scan_state_job" CHECK ("event_scan_state"."job" in ('earnings_scan', 'earnings_rebuild', 'earnings_backfill', 'deals_scan', 'deals_rebuild', 'calendar', 'deal_closes', 'fng_poll', 'fng_backfill', 'index_quotes'));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "index_snapshot" TO tm_secrets;--> statement-breakpoint
GRANT SELECT ON "index_snapshot" TO tm_app;
