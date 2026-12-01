-- Fear & Greed Index (brief v0.2, N474, ADR 0140): CNN's daily score stored once for everyone.
-- Days are written once and never rewritten, so the worker may only insert them; the latest
-- reading and the last good/failed raw payloads are kept up to date in place.
CREATE TABLE "sentiment_day" (
	"series" text NOT NULL,
	"date" date NOT NULL,
	"score" numeric NOT NULL,
	"rating" text NOT NULL,
	"components" jsonb,
	"known_at" timestamp with time zone NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"via" text NOT NULL,
	"source" text DEFAULT 'cnn' NOT NULL,
	CONSTRAINT "sentiment_day_series_date_pk" PRIMARY KEY("series","date"),
	CONSTRAINT "sentiment_day_source" CHECK ("sentiment_day"."source" = 'cnn'),
	CONSTRAINT "sentiment_day_via" CHECK ("sentiment_day"."via" in ('backfill', 'poll')),
	CONSTRAINT "sentiment_day_score" CHECK ("sentiment_day"."score" >= 0 and "sentiment_day"."score" <= 100)
);
--> statement-breakpoint
CREATE TABLE "sentiment_payload" (
	"series" text NOT NULL,
	"kind" text NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"status" integer,
	"error" text,
	"body" text,
	CONSTRAINT "sentiment_payload_series_kind_pk" PRIMARY KEY("series","kind"),
	CONSTRAINT "sentiment_payload_kind" CHECK ("sentiment_payload"."kind" in ('good', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "sentiment_reading" (
	"series" text PRIMARY KEY NOT NULL,
	"reading" jsonb NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event_scan_state" DROP CONSTRAINT "event_scan_state_job";--> statement-breakpoint
ALTER TABLE "event_scan_state" ADD CONSTRAINT "event_scan_state_job" CHECK ("event_scan_state"."job" in ('earnings_scan', 'earnings_rebuild', 'earnings_backfill', 'deals_scan', 'deals_rebuild', 'calendar', 'deal_closes', 'fng_poll', 'fng_backfill'));--> statement-breakpoint
GRANT SELECT, INSERT ON "sentiment_day" TO tm_secrets;--> statement-breakpoint
GRANT SELECT ON "sentiment_day" TO tm_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "sentiment_reading" TO tm_secrets;--> statement-breakpoint
GRANT SELECT ON "sentiment_reading" TO tm_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "sentiment_payload" TO tm_secrets;
