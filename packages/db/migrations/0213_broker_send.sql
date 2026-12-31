CREATE TABLE "broker_send" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"client_order_id" text NOT NULL,
	"broker_order_id" text,
	"state" text DEFAULT 'sending' NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"quantity" numeric NOT NULL,
	"message" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "broker_send_client_uq" UNIQUE("account_id","client_order_id"),
	CONSTRAINT "broker_send_state" CHECK ("broker_send"."state" in ('sending', 'sent', 'refused', 'not_sent')),
	CONSTRAINT "broker_send_linked" CHECK (("broker_send"."state" = 'sent') = ("broker_send"."broker_order_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "broker_send" ADD CONSTRAINT "broker_send_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broker_send" ADD CONSTRAINT "broker_send_account_fk" FOREIGN KEY ("account_id","user_id") REFERENCES "public"."trading_account"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "broker_send_broker_uq" ON "broker_send" USING btree ("account_id","broker_order_id") WHERE "broker_send"."broker_order_id" is not null;--> statement-breakpoint
CREATE TRIGGER broker_send_set_updated_at BEFORE UPDATE ON "broker_send"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
-- N959 (ADR 0242): a send record is its owner's only. The worker and the live service write it in
-- its own transaction before the order goes; nobody deletes one (only the account's removal does).
ALTER TABLE "broker_send" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "broker_send" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "broker_send" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "broker_send" TO tm_app;
