-- A Wheel's sales (Wheel brief v0.5 G1, N407, N408, ADR 0126): one row per put or call a Wheel
-- run sold to open, rebuilt from the run's fills; and the notification kinds for an assigned put
-- and a called-away call (G9).
CREATE TABLE "wheel_sale" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"runtime_id" uuid NOT NULL,
	"cycle_id" uuid NOT NULL,
	"open_intent_id" uuid NOT NULL,
	"instrument_id" uuid NOT NULL,
	"option_right" text NOT NULL,
	"strike" numeric NOT NULL,
	"expiry" date NOT NULL,
	"contracts" numeric NOT NULL,
	"premium" numeric NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"confirmation" text DEFAULT 'none' NOT NULL,
	"closed_at" timestamp with time zone,
	"close_cost" numeric DEFAULT '0' NOT NULL,
	"share_basis" numeric,
	"share_pl" numeric,
	"notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wheel_sale_id_user_uq" UNIQUE("id","user_id"),
	CONSTRAINT "wheel_sale_open_uq" UNIQUE("runtime_id","open_intent_id"),
	CONSTRAINT "wheel_sale_right" CHECK ("wheel_sale"."option_right" in ('put', 'call')),
	CONSTRAINT "wheel_sale_status" CHECK ("wheel_sale"."status" in ('open', 'expired', 'assigned', 'called_away', 'bought_back', 'superseded')),
	CONSTRAINT "wheel_sale_confirmation" CHECK ("wheel_sale"."confirmation" in ('none', 'awaiting', 'confirmed', 'superseded')),
	CONSTRAINT "wheel_sale_contracts_positive" CHECK ("wheel_sale"."contracts" > 0)
);
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_kind";--> statement-breakpoint
ALTER TABLE "wheel_sale" ADD CONSTRAINT "wheel_sale_runtime_id_user_id_strategy_runtime_id_user_id_fk" FOREIGN KEY ("runtime_id","user_id") REFERENCES "public"."strategy_runtime"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wheel_sale" ADD CONSTRAINT "wheel_sale_cycle_id_user_id_strategy_cycle_id_user_id_fk" FOREIGN KEY ("cycle_id","user_id") REFERENCES "public"."strategy_cycle"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "wheel_sale_runtime_idx" ON "wheel_sale" USING btree ("runtime_id","opened_at");--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_kind" CHECK ("notification"."kind" in ('strategy_started', 'strategy_stopped', 'triggered', 'order_rejected', 'order_canceled', 'partial_fill', 'filled', 'disconnect', 'stale_data', 'risk_pause', 'reconciliation_mismatch', 'billing', 'share_received', 'share_accepted', 'share_declined', 'storage_alert', 'option_assigned', 'option_called_away'));--> statement-breakpoint
CREATE TRIGGER wheel_sale_set_updated_at BEFORE UPDATE ON "wheel_sale"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
ALTER TABLE "wheel_sale" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "wheel_sale" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "wheel_sale" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "wheel_sale" TO tm_app;
