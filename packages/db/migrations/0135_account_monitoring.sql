-- Account monitoring (brief v0.2; N467-N469, ADR 0139). The broker's latest
-- figures on the account with their own as-of time, the same figures on each
-- valuation, the untracked-orders summary, the broker-figures poll's queue,
-- four account-level incident kinds and the account_alert notification kind.
ALTER TABLE "execution_incident" DROP CONSTRAINT "execution_incident_kind";--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_kind";--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "broker_buying_power" numeric;--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "broker_options_buying_power" numeric;--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "broker_regt_buying_power" numeric;--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "broker_long_market_value" numeric;--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "broker_short_market_value" numeric;--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "explained_by_options" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_cash" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_buying_power" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_options_buying_power" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_regt_buying_power" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_long_market_value" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_short_market_value" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_initial_margin" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_maintenance_margin" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_last_equity" numeric;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_figures_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_untracked_orders" jsonb;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_orders_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_polled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trading_account" ADD COLUMN "broker_poll_lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "execution_incident" ADD CONSTRAINT "execution_incident_kind" CHECK ("execution_incident"."kind" in ('reconciliation_mismatch', 'repeated_rejects', 'stale_data', 'feed_loss', 'broker_disconnected', 'safety_close', 'account_daily_loss', 'account_feed', 'account_shortfall', 'account_buying_power', 'account_oversubscribed', 'account_drift'));--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_kind" CHECK ("notification"."kind" in ('strategy_started', 'strategy_stopped', 'triggered', 'order_rejected', 'order_canceled', 'partial_fill', 'filled', 'disconnect', 'stale_data', 'risk_pause', 'reconciliation_mismatch', 'billing', 'share_received', 'share_accepted', 'share_declined', 'storage_alert', 'option_assigned', 'option_called_away', 'process_moved', 'account_alert'));
--> statement-breakpoint
-- The broker-figures poll (N467): accounts whose broker was last asked more
-- than p_every_seconds ago, leased so one worker asks at a time. The interval
-- is the caller's: 5 minutes in session, 15 outside it.
CREATE FUNCTION claim_broker_figures(p_lease_seconds integer, p_every_seconds integer, p_limit integer)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF p_lease_seconds NOT BETWEEN 5 AND 3600 OR p_every_seconds NOT BETWEEN 10 AND 86400
     OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid queue arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  RETURN QUERY
  UPDATE trading_account AS a
     SET broker_poll_lease_expires_at = now() + make_interval(secs => p_lease_seconds)
   WHERE a.id IN (
           SELECT t.id FROM trading_account AS t
            WHERE t.is_active
              -- The built-in paper account keeps no broker figures (ADR 0020).
              AND NOT EXISTS (SELECT 1 FROM broker_connection AS c
                               WHERE c.id = t.broker_connection_id AND c.provider = 'demo')
              AND (t.broker_poll_lease_expires_at IS NULL OR t.broker_poll_lease_expires_at < now())
              AND (t.broker_polled_at IS NULL OR t.broker_polled_at < now() - make_interval(secs => p_every_seconds))
            ORDER BY t.broker_polled_at NULLS FIRST
            FOR UPDATE SKIP LOCKED
            LIMIT p_limit)
  RETURNING a.id, a.user_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_broker_figures(integer, integer, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_broker_figures(integer, integer, integer) TO tm_app;
