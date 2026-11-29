-- A strategy's type, Options or Stock-ETF (Wheel brief v0.5 §12, N412, ADR 0126), derived from
-- its definition: Options when any Entry or Exit leg (entry groups included) is a call or a put,
-- or an Exit rule is options-only; otherwise Stock-ETF, state machines included. The app derives
-- it on every save (strategyCategory); this backfill applies the same rule to every existing
-- draft and version, and a test compares the two for every row (T5).
ALTER TABLE "strategy" ADD COLUMN "category" text DEFAULT 'stock_etf' NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy_version" ADD COLUMN "category" text DEFAULT 'stock_etf' NOT NULL;--> statement-breakpoint
ALTER TABLE "strategy" ADD CONSTRAINT "strategy_category" CHECK ("strategy"."category" in ('options', 'stock_etf'));--> statement-breakpoint
ALTER TABLE "strategy_version" ADD CONSTRAINT "strategy_version_category" CHECK ("strategy_version"."category" in ('options', 'stock_etf'));--> statement-breakpoint
CREATE FUNCTION strategy_category_of(def jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN def ->> 'form' = 'state_machine' THEN 'stock_etf'
    WHEN jsonb_path_exists(def, '$.entry.orders[*] ? (exists(@.option))')
      OR jsonb_path_exists(def, '$.exit.orders[*] ? (exists(@.option))')
      OR jsonb_path_exists(def, '$.groups[*].entry.orders[*] ? (exists(@.option))')
      OR jsonb_path_exists(def, '$.groups[*].exit.orders[*] ? (exists(@.option))')
      OR jsonb_path_exists(def, '$.exit.rules[*] ? (@.kind == "optionTarget" || @.kind == "optionDte" || @.kind == "optionRoll")')
      OR jsonb_path_exists(def, '$.groups[*].exit.rules[*] ? (@.kind == "optionTarget" || @.kind == "optionDte" || @.kind == "optionRoll")')
      THEN 'options'
    ELSE 'stock_etf'
  END
$$;--> statement-breakpoint
-- Versions are immutable (0005); the guard is off for this one backfill only. The strategy's
-- updated_at stays as it was, so the Lab's "Recently updated" order does not change.
ALTER TABLE "strategy_version" DISABLE TRIGGER strategy_version_immutable;--> statement-breakpoint
UPDATE "strategy_version" SET "category" = strategy_category_of("definition");--> statement-breakpoint
ALTER TABLE "strategy_version" ENABLE TRIGGER strategy_version_immutable;--> statement-breakpoint
ALTER TABLE "strategy" DISABLE TRIGGER strategy_set_updated_at;--> statement-breakpoint
UPDATE "strategy" SET "category" = strategy_category_of("draft_definition");--> statement-breakpoint
ALTER TABLE "strategy" ENABLE TRIGGER strategy_set_updated_at;--> statement-breakpoint
DROP FUNCTION strategy_category_of(jsonb);
