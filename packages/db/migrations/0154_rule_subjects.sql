DROP INDEX "execution_incident_open_uq";--> statement-breakpoint
ALTER TABLE "execution_incident" ADD COLUMN "subject_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_incident_open_uq" ON "execution_incident" USING btree ("user_id","kind",coalesce("runtime_id"::text, ''),coalesce("account_id"::text, ''),coalesce("rule_id"::text, ''),coalesce("subject_id"::text, '')) WHERE "execution_incident"."resolved_at" is null;--> statement-breakpoint
-- Step 5 (N613): rule incidents name their subject; the seed rule's are accounts.
UPDATE "execution_incident" SET "subject_id" = "account_id"
 WHERE "kind" = 'rule_alert' AND "subject_id" IS NULL;--> statement-breakpoint
-- Shortfall (1.2) and drift at the close (1.5) are rules now. Any still open
-- closes by upgrade, keeping its opened time; its rule re-opens it at the next
-- evaluation if the condition still holds.
INSERT INTO "incident_event" ("user_id", "incident_id", "kind", "actor", "at", "readings", "note")
SELECT "user_id", "id", 'closed_by_upgrade', 'system', now(), "details",
       'Closed by the upgrade to configurable rules: a rule now watches this.'
  FROM "execution_incident"
 WHERE "kind" IN ('account_shortfall', 'account_drift') AND "resolved_at" IS NULL;--> statement-breakpoint
UPDATE "execution_incident"
   SET "resolved_at" = now(), "resolved_by" = 'system',
       "resolution" = 'Closed by upgrade: a configurable rule now watches this.'
 WHERE "kind" IN ('account_shortfall', 'account_drift') AND "resolved_at" IS NULL;
