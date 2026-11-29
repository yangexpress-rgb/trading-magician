-- Options processes on paper (process brief v0.1, ADR 0127 P2; N420 to N423): each sale records
-- the block that opened it and whether it was sold or bought to open, a bought contract can be
-- sold early, a unit's move between blocks is a strategy_transition of kind 'process', and a move
-- is told with a 'process_moved' notification.
ALTER TABLE "notification" DROP CONSTRAINT "notification_kind";--> statement-breakpoint
ALTER TABLE "strategy_transition" DROP CONSTRAINT "strategy_transition_kind";--> statement-breakpoint
ALTER TABLE "strategy_transition" DROP CONSTRAINT "strategy_transition_outcome";--> statement-breakpoint
ALTER TABLE "wheel_sale" DROP CONSTRAINT "wheel_sale_status";--> statement-breakpoint
ALTER TABLE "wheel_sale" ADD COLUMN "block_id" text;--> statement-breakpoint
ALTER TABLE "wheel_sale" ADD COLUMN "side" text DEFAULT 'short' NOT NULL;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_kind" CHECK ("notification"."kind" in ('strategy_started', 'strategy_stopped', 'triggered', 'order_rejected', 'order_canceled', 'partial_fill', 'filled', 'disconnect', 'stale_data', 'risk_pause', 'reconciliation_mismatch', 'billing', 'share_received', 'share_accepted', 'share_declined', 'storage_alert', 'option_assigned', 'option_called_away', 'process_moved'));--> statement-breakpoint
ALTER TABLE "strategy_transition" ADD CONSTRAINT "strategy_transition_kind" CHECK ("strategy_transition"."kind" in ('start', 'switch', 'process'));--> statement-breakpoint
ALTER TABLE "strategy_transition" ADD CONSTRAINT "strategy_transition_outcome" CHECK ("strategy_transition"."outcome" in ('switched_no_orders', 'rebalancing', 'done', 'incomplete', 'stuck', 'superseded', 'expired', 'assigned', 'closed_early'));--> statement-breakpoint
ALTER TABLE "wheel_sale" ADD CONSTRAINT "wheel_sale_side" CHECK ("wheel_sale"."side" in ('short', 'long'));--> statement-breakpoint
ALTER TABLE "wheel_sale" ADD CONSTRAINT "wheel_sale_status" CHECK ("wheel_sale"."status" in ('open', 'expired', 'assigned', 'called_away', 'bought_back', 'sold', 'superseded'));