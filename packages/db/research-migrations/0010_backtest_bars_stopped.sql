-- A back test closes a stock whose bars stop at its last price (ADR 0217). The list is Core's
-- (migration 0191): it had not followed the options reasons Core got in 0119 and 0120.
ALTER TABLE "backtest_trade" DROP CONSTRAINT "backtest_trade_exit_reason";
--> statement-breakpoint
ALTER TABLE "backtest_trade" ADD CONSTRAINT "backtest_trade_exit_reason" CHECK ("backtest_trade"."exit_reason" is null or "backtest_trade"."exit_reason" in ('condition', 'time_stop', 'rebalance', 'atr_stop', 'expected_move', 'trailing_stop', 'session_end', 'strategy_trailing_stop', 'option_target', 'option_dte', 'expired_worthless', 'exercised', 'assigned', 'closed_before_expiry', 'dividend_risk', 'bars_stopped'));
