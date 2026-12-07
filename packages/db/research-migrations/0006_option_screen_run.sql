-- The IV/RV premium-selling screen's daily output (brief v0.1, N644, ADR 0172):
-- one row per screen per scan day, written by the worker, read on the page.
CREATE TABLE IF NOT EXISTS "option_screen_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"screen" text NOT NULL,
	"scan_date" date NOT NULL,
	"output" jsonb NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	CONSTRAINT "option_screen_run_uq" UNIQUE("screen","scan_date")
);
--> statement-breakpoint
GRANT SELECT ON TABLE option_screen_run TO tm_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE option_screen_run TO tm_secrets;
