CREATE TABLE "open_batch_member" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"batch_order_id" uuid NOT NULL,
	"intent_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"quantity" numeric NOT NULL,
	"booked_quantity" numeric,
	CONSTRAINT "open_batch_member_intent_uq" UNIQUE("intent_id")
);
--> statement-breakpoint
CREATE TABLE "open_batch_order" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"instrument_id" uuid NOT NULL,
	"symbol" text NOT NULL,
	"direction" text,
	"quantity" numeric NOT NULL,
	"client_order_id" text NOT NULL,
	"broker_order_id" text,
	"at_open" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"updates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"filled_quantity" numeric DEFAULT '0' NOT NULL,
	"average_price" numeric,
	"price" numeric,
	"price_source" text,
	"reason" text,
	"tie_out" jsonb,
	"sent_at" timestamp with time zone,
	"booked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "open_batch_order_client_uq" UNIQUE("client_order_id"),
	CONSTRAINT "open_batch_order_state" CHECK ("open_batch_order"."state" in ('pending', 'sent', 'awaiting_price', 'booked')),
	CONSTRAINT "open_batch_order_direction" CHECK ("open_batch_order"."direction" is null or "open_batch_order"."direction" in ('buy', 'sell'))
);
--> statement-breakpoint
CREATE TABLE "open_batch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"session_date" text NOT NULL,
	"formed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "open_batch_member" ADD CONSTRAINT "open_batch_member_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "open_batch_member" ADD CONSTRAINT "open_batch_member_batch_order_id_open_batch_order_id_fk" FOREIGN KEY ("batch_order_id") REFERENCES "public"."open_batch_order"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "open_batch_member" ADD CONSTRAINT "open_batch_member_intent_id_user_id_order_intent_id_user_id_fk" FOREIGN KEY ("intent_id","user_id") REFERENCES "public"."order_intent"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "open_batch_order" ADD CONSTRAINT "open_batch_order_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "open_batch_order" ADD CONSTRAINT "open_batch_order_batch_id_open_batch_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."open_batch"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "open_batch_order" ADD CONSTRAINT "open_batch_order_instrument_id_instrument_id_fk" FOREIGN KEY ("instrument_id") REFERENCES "public"."instrument"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "open_batch" ADD CONSTRAINT "open_batch_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "open_batch" ADD CONSTRAINT "open_batch_account_id_trading_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."trading_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "open_batch_member_order_idx" ON "open_batch_member" USING btree ("batch_order_id");--> statement-breakpoint
CREATE INDEX "open_batch_order_account_idx" ON "open_batch_order" USING btree ("account_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "open_batch_account_session_uq" ON "open_batch" USING btree ("account_id","session_date");--> statement-breakpoint
-- An account's open batch is its owner's only (N686, ADR 0189).
ALTER TABLE "open_batch" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "open_batch" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "open_batch" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());--> statement-breakpoint
GRANT SELECT, INSERT ON "open_batch" TO tm_app;--> statement-breakpoint
ALTER TABLE "open_batch_order" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "open_batch_order" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "open_batch_order" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "open_batch_order" TO tm_app;--> statement-breakpoint
ALTER TABLE "open_batch_member" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "open_batch_member" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "open_batch_member" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "open_batch_member" TO tm_app;
