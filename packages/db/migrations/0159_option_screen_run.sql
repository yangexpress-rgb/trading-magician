CREATE TABLE "option_screen_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"screen" text NOT NULL,
	"scan_date" date NOT NULL,
	"output" jsonb NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	CONSTRAINT "option_screen_run_uq" UNIQUE("screen","scan_date")
);
--> statement-breakpoint
-- The IV/RV screen's daily output (N644, ADR 0172): global research data, written
-- by the worker only; the app reads it on Research › Screener.
GRANT SELECT ON TABLE option_screen_run TO tm_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE option_screen_run TO tm_secrets;
