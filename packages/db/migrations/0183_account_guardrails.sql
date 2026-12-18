-- N781 (spec Dec 18 P1-2): account guardrails. A maximum drawdown from the high-water mark, the
-- budget for running allocations, extra symbols that need a strategy daily loss limit, and the
-- drawdown halt and incident kinds.
ALTER TABLE "execution_incident" DROP CONSTRAINT "execution_incident_kind";--> statement-breakpoint
ALTER TABLE "trading_account" DROP CONSTRAINT "trading_account_halt";--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "max_drawdown_pct" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "allocation_headroom_pct" numeric DEFAULT '100' NOT NULL;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "loss_limit_symbols" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_incident" ADD CONSTRAINT "execution_incident_kind" CHECK ("execution_incident"."kind" in ('reconciliation_mismatch', 'repeated_rejects', 'stale_data', 'feed_loss', 'broker_disconnected', 'safety_close', 'account_daily_loss', 'account_drawdown', 'account_feed', 'account_shortfall', 'account_buying_power', 'account_oversubscribed', 'account_drift', 'rule_alert', 'strategy_loss_stop', 'feed_failover', 'close_blocked', 'entry_not_taken', 'open_batch_miss'));--> statement-breakpoint
ALTER TABLE "trading_account" ADD CONSTRAINT "trading_account_guardrails" CHECK (("trading_account"."max_drawdown_pct" is null or ("trading_account"."max_drawdown_pct" > 0 and "trading_account"."max_drawdown_pct" <= 100)) and "trading_account"."allocation_headroom_pct" > 0 and "trading_account"."allocation_headroom_pct" <= 1000);--> statement-breakpoint
ALTER TABLE "trading_account" ADD CONSTRAINT "trading_account_halt" CHECK (("trading_account"."halt_kind" is null) = ("trading_account"."halted_at" is null) and ("trading_account"."halt_kind" is null or "trading_account"."halt_kind" in ('kill_switch', 'daily_loss', 'drawdown')) and ((coalesce("trading_account"."halt_kind", '') = 'daily_loss') = ("trading_account"."halt_date" is not null)));--> statement-breakpoint
-- The account daily loss limit now holds new entries instead of pausing runs (exits keep working).
UPDATE "alert_rule" SET "consequence" = 'hold_entries', "description" = 'The account''s loss today reached its own daily loss limit. New entries on the account are held for the rest of the New York day; exits keep working and positions stay.' WHERE "key" = 'account_daily_loss';
