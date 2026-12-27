CREATE TABLE "setup_change" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"what" text NOT NULL,
	"from_value" text,
	"to_value" text,
	CONSTRAINT "setup_change_kind" CHECK ("setup_change"."kind" in ('restart', 'install', 'switch')),
	CONSTRAINT "setup_change_what" CHECK (char_length("setup_change"."what") BETWEEN 1 AND 60),
	CONSTRAINT "setup_change_from" CHECK (char_length("setup_change"."from_value") <= 120),
	CONSTRAINT "setup_change_to" CHECK (char_length("setup_change"."to_value") <= 120)
);
--> statement-breakpoint
CREATE TABLE "setup_run" (
	"job_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"ok" boolean,
	"result" text,
	"host" text NOT NULL,
	CONSTRAINT "setup_run_job_id_started_at_pk" PRIMARY KEY("job_id","started_at"),
	CONSTRAINT "setup_run_job" CHECK (char_length("setup_run"."job_id") BETWEEN 1 AND 60),
	CONSTRAINT "setup_run_result" CHECK (char_length("setup_run"."result") <= 240),
	CONSTRAINT "setup_run_host" CHECK ("setup_run"."host" in ('studio', 'railway', 'store'))
);
--> statement-breakpoint
CREATE INDEX "setup_change_at_idx" ON "setup_change" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "setup_change_once" ON "setup_change" USING btree ("kind","what","at");--> statement-breakpoint
-- N911: written by the web app (the Studio's hello, store installs) and read on Patterns › Setup;
-- the worker, the backup and the trainer write theirs with their own logins.
GRANT SELECT, INSERT, UPDATE, DELETE ON "setup_run" TO tm_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "setup_change" TO tm_app;
