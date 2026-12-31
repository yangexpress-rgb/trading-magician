CREATE TABLE "live_deploy_hold" (
	"commit" text PRIMARY KEY NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"released_by" uuid
);
--> statement-breakpoint
ALTER TABLE "live_deploy_hold" ADD CONSTRAINT "live_deploy_hold_released_by_user_id_fk" FOREIGN KEY ("released_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- N962 (ADR 0245): one row per commit the live service has started on. Not a tenant's row: the
-- live service opens it at start; the owner's release (an admin, with his password) closes it.
-- Nobody deletes one.
ALTER TABLE "live_deploy_hold" ADD CONSTRAINT "live_deploy_hold_commit" CHECK (char_length("commit") between 1 and 64);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "live_deploy_hold" TO tm_app;

--> statement-breakpoint
CREATE TABLE "live_switch" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"enabled" boolean NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "live_switch" ADD CONSTRAINT "live_switch_one" CHECK ("id" = 1);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "live_switch" TO tm_app;
