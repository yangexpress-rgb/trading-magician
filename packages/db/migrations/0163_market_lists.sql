-- Alpaca Plus data (ADR 0181): the screener lists (N665), one row per list replaced in
-- place by the worker, and corporate actions beyond cash dividends on held symbols (N662),
-- kept once for everyone with a notification kind for holders. The app only reads both.
CREATE TABLE "corporate_action" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"symbol" text NOT NULL,
	"other_symbol" text,
	"process_date" date,
	"effective_date" date,
	"old_rate" numeric,
	"new_rate" numeric,
	"cash_rate" numeric,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "corporate_action_kind" CHECK ("corporate_action"."kind" in ('forward_split', 'reverse_split', 'unit_split', 'spin_off', 'cash_merger', 'stock_merger', 'stock_and_cash_merger', 'redemption', 'name_change', 'worthless_removal'))
);
--> statement-breakpoint
CREATE TABLE "market_list" (
	"kind" text PRIMARY KEY NOT NULL,
	"rows" jsonb NOT NULL,
	"as_of" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "market_list_kind" CHECK ("market_list"."kind" in ('most_active_volume', 'most_active_trades', 'gainers', 'losers'))
);
--> statement-breakpoint
ALTER TABLE "event_scan_state" DROP CONSTRAINT "event_scan_state_job";--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_kind";--> statement-breakpoint
CREATE INDEX "corporate_action_symbol_idx" ON "corporate_action" USING btree ("symbol","process_date");--> statement-breakpoint
ALTER TABLE "event_scan_state" ADD CONSTRAINT "event_scan_state_job" CHECK ("event_scan_state"."job" in ('earnings_scan', 'earnings_rebuild', 'earnings_backfill', 'deals_scan', 'deals_rebuild', 'calendar', 'deal_closes', 'fng_poll', 'fng_backfill', 'index_quotes', 'market_lists', 'corporate_actions'));--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_kind" CHECK ("notification"."kind" in ('strategy_started', 'strategy_stopped', 'triggered', 'order_rejected', 'order_canceled', 'partial_fill', 'filled', 'disconnect', 'stale_data', 'risk_pause', 'reconciliation_mismatch', 'billing', 'share_received', 'share_accepted', 'share_declined', 'storage_alert', 'option_assigned', 'option_called_away', 'process_moved', 'account_alert', 'option_sit_outs', 'corporate_action'));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "market_list" TO tm_secrets;--> statement-breakpoint
GRANT SELECT ON "market_list" TO tm_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "corporate_action" TO tm_secrets;--> statement-breakpoint
GRANT SELECT ON "corporate_action" TO tm_app;--> statement-breakpoint
-- N662: every member's held stock symbols (an option counts as its underlying), from the
-- latest position snapshot of each account and instrument when not zero. Crosses tenants,
-- so only the worker's tm_secrets role may call it.
CREATE OR REPLACE FUNCTION held_symbol_owners()
  RETURNS TABLE (user_id uuid, symbol text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
  SELECT DISTINCT latest.user_id, coalesce(u.symbol, i.symbol)
    FROM (
      SELECT DISTINCT ON (p.account_id, p.instrument_id) p.user_id, p.instrument_id, p.quantity
        FROM position_snapshot p
       ORDER BY p.account_id, p.instrument_id, p.as_of DESC, p.created_at DESC
    ) latest
    JOIN instrument i ON i.id = latest.instrument_id
    LEFT JOIN instrument u ON i.asset_class = 'option' AND u.id = i.underlying_id
   WHERE latest.quantity <> 0
     AND NOT i.is_demo
     AND (i.asset_class IN ('stock', 'etf') OR u.id IS NOT NULL);
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION held_symbol_owners() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION held_symbol_owners() TO tm_secrets;
