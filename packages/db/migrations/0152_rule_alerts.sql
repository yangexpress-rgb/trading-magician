CREATE TABLE "alert_rule_state" (
	"rule_id" uuid NOT NULL,
	"subject_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"band" text DEFAULT 'none' NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"readings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"evaluated_at" timestamp with time zone,
	"skipped_at" timestamp with time zone,
	"skip_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_rule_state_rule_id_subject_id_pk" PRIMARY KEY("rule_id","subject_id"),
	CONSTRAINT "alert_rule_state_band" CHECK ("alert_rule_state"."band" in ('none', 'notification', 'hard'))
);
--> statement-breakpoint
CREATE TABLE "alert_rule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"scope" text NOT NULL,
	"notify_set" jsonb,
	"hard_set" jsonb,
	"consequence" text DEFAULT 'hold_entries' NOT NULL,
	"auto_close" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_rule_scope" CHECK ("alert_rule"."scope" in ('account', 'run', 'system')),
	CONSTRAINT "alert_rule_consequence" CHECK ("alert_rule"."consequence" in ('hold_entries', 'pause_runs')),
	CONSTRAINT "alert_rule_name" CHECK (char_length("alert_rule"."name") between 1 and 80),
	CONSTRAINT "alert_rule_description" CHECK (char_length("alert_rule"."description") <= 500)
);
--> statement-breakpoint
CREATE TABLE "incident_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"incident_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"actor" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"readings" jsonb,
	"note" text,
	"dedupe_key" text,
	CONSTRAINT "incident_event_actor" CHECK ("incident_event"."actor" in ('system', 'user')),
	CONSTRAINT "incident_event_kind" CHECK ("incident_event"."kind" in ('opened', 'escalated', 'dismissed', 'resolve_refused', 'resolved', 'reopened', 'auto_closed', 'closed_by_upgrade', 'paused', 'auto_resumed', 'retry_scheduled', 'gave_up', 'entries_held', 'note')),
	CONSTRAINT "incident_event_note_length" CHECK (char_length("incident_event"."note") <= 500)
);
--> statement-breakpoint
ALTER TABLE "execution_incident" DROP CONSTRAINT "execution_incident_kind";--> statement-breakpoint
DROP INDEX "execution_incident_open_uq";--> statement-breakpoint
ALTER TABLE "execution_incident" ADD COLUMN "rule_id" uuid;--> statement-breakpoint
ALTER TABLE "execution_incident" ADD COLUMN "band" text;--> statement-breakpoint
ALTER TABLE "execution_incident" ADD COLUMN "holds_entries" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_rule_state" ADD CONSTRAINT "alert_rule_state_rule_id_alert_rule_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."alert_rule"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_rule_state" ADD CONSTRAINT "alert_rule_state_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_rule" ADD CONSTRAINT "alert_rule_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_event" ADD CONSTRAINT "incident_event_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_event" ADD CONSTRAINT "incident_event_incident_id_execution_incident_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."execution_incident"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "alert_rule_key_uq" ON "alert_rule" USING btree ("user_id","key");--> statement-breakpoint
CREATE INDEX "incident_event_incident_idx" ON "incident_event" USING btree ("incident_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_event_dedupe_uq" ON "incident_event" USING btree ("incident_id","dedupe_key") WHERE "incident_event"."dedupe_key" is not null;--> statement-breakpoint
CREATE INDEX "execution_incident_hold_idx" ON "execution_incident" USING btree ("account_id") WHERE "execution_incident"."holds_entries" and "execution_incident"."resolved_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_incident_open_uq" ON "execution_incident" USING btree ("user_id","kind",coalesce("runtime_id"::text, ''),coalesce("account_id"::text, ''),coalesce("rule_id"::text, '')) WHERE "execution_incident"."resolved_at" is null;--> statement-breakpoint
ALTER TABLE "execution_incident" ADD CONSTRAINT "execution_incident_band" CHECK ("execution_incident"."band" is null or "execution_incident"."band" in ('notification', 'hard'));--> statement-breakpoint
ALTER TABLE "execution_incident" ADD CONSTRAINT "execution_incident_kind" CHECK ("execution_incident"."kind" in ('reconciliation_mismatch', 'repeated_rejects', 'stale_data', 'feed_loss', 'broker_disconnected', 'safety_close', 'account_daily_loss', 'account_feed', 'account_shortfall', 'account_buying_power', 'account_oversubscribed', 'account_drift', 'rule_alert', 'strategy_loss_stop', 'feed_failover'));--> statement-breakpoint
-- A person's rules, their state and incident history are theirs only (N605, ADR 0159).
ALTER TABLE "alert_rule" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "alert_rule" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "alert_rule" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "alert_rule" TO tm_app;--> statement-breakpoint
ALTER TABLE "alert_rule_state" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "alert_rule_state" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "alert_rule_state" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "alert_rule_state" TO tm_app;--> statement-breakpoint
ALTER TABLE "incident_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "incident_event" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "incident_event" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());--> statement-breakpoint
-- History is never rewritten: events are added, never changed or deleted.
GRANT SELECT, INSERT ON "incident_event" TO tm_app;--> statement-breakpoint
-- §8: the hardcoded "books over 125%" incident is retired. Any still open closes
-- by upgrade, keeping its opened time, with its history recorded.
INSERT INTO "incident_event" ("user_id", "incident_id", "kind", "actor", "at", "readings", "note")
SELECT "user_id", "id", 'opened', 'system', "opened_at", "details", NULL
  FROM "execution_incident"
 WHERE "kind" = 'account_oversubscribed' AND "resolved_at" IS NULL;--> statement-breakpoint
INSERT INTO "incident_event" ("user_id", "incident_id", "kind", "actor", "at", "readings", "note")
SELECT "user_id", "id", 'closed_by_upgrade', 'system', now(), "details",
       'Closed by the upgrade to configurable rules: "Books over the account" replaces the 125% rule.'
  FROM "execution_incident"
 WHERE "kind" = 'account_oversubscribed' AND "resolved_at" IS NULL;--> statement-breakpoint
UPDATE "execution_incident"
   SET "resolved_at" = now(), "resolved_by" = 'system',
       "resolution" = 'Closed by upgrade: the rule "Books over the account" replaces the 125% rule.'
 WHERE "kind" = 'account_oversubscribed' AND "resolved_at" IS NULL;
