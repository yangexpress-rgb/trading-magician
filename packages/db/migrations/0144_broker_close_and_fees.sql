CREATE TABLE "account_adjustment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"effective_date" date NOT NULL,
	"amount" numeric NOT NULL,
	"label" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "broker_fee_share" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"fee_id" uuid NOT NULL,
	"fill_id" uuid NOT NULL,
	"runtime_id" uuid NOT NULL,
	"amount" numeric NOT NULL,
	CONSTRAINT "broker_fee_share_uq" UNIQUE("fee_id","fill_id"),
	CONSTRAINT "broker_fee_share_amount" CHECK ("broker_fee_share"."amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "broker_fee" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"trade_date" date NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric NOT NULL,
	"description" text NOT NULL,
	"attributed" boolean NOT NULL,
	"catch_up" boolean DEFAULT false NOT NULL,
	"booked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "broker_fee_external_uq" UNIQUE("account_id","external_id"),
	CONSTRAINT "broker_fee_amount" CHECK ("broker_fee"."amount" >= 0),
	CONSTRAINT "broker_fee_kind" CHECK ("broker_fee"."kind" in ('reg', 'cat', 'taf', 'other'))
);
--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "close_status" text;--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "close_source" text;--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "provisional" jsonb;--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "app_cash" numeric;--> statement-breakpoint
ALTER TABLE "account_valuation" ADD COLUMN "close_lines" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "account_adjustment" ADD CONSTRAINT "account_adjustment_account_id_user_id_trading_account_id_user_id_fk" FOREIGN KEY ("account_id","user_id") REFERENCES "public"."trading_account"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broker_fee_share" ADD CONSTRAINT "broker_fee_share_fee_id_broker_fee_id_fk" FOREIGN KEY ("fee_id") REFERENCES "public"."broker_fee"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broker_fee_share" ADD CONSTRAINT "broker_fee_share_fill_id_fill_id_fk" FOREIGN KEY ("fill_id") REFERENCES "public"."fill"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broker_fee" ADD CONSTRAINT "broker_fee_account_id_user_id_trading_account_id_user_id_fk" FOREIGN KEY ("account_id","user_id") REFERENCES "public"."trading_account"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_adjustment_account_idx" ON "account_adjustment" USING btree ("account_id","effective_date");--> statement-breakpoint
CREATE INDEX "broker_fee_share_fill_idx" ON "broker_fee_share" USING btree ("fill_id");--> statement-breakpoint
CREATE INDEX "broker_fee_account_date_idx" ON "broker_fee" USING btree ("account_id","trade_date");--> statement-breakpoint
ALTER TABLE "account_valuation" ADD CONSTRAINT "account_valuation_close_status" CHECK ("account_valuation"."close_status" is null or "account_valuation"."close_status" in ('provisional', 'final'));--> statement-breakpoint
-- O-013 (ADR 0149): broker fees, their shares and starting-figure corrections are per user.
ALTER TABLE "broker_fee" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "broker_fee" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "broker_fee" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "broker_fee" TO tm_app;
--> statement-breakpoint
ALTER TABLE "broker_fee_share" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "broker_fee_share" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "broker_fee_share" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON "broker_fee_share" TO tm_app;
--> statement-breakpoint
ALTER TABLE "account_adjustment" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_adjustment" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "account_adjustment" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON "account_adjustment" TO tm_app;
--> statement-breakpoint
-- Existing rows: what the app's cash was (equity less holdings), and the closes
-- recorded so far stay final as read at the close. The Dec 2, 2026 close and
-- any later one become provisional, so the next pass values them from the
-- broker's official close (the O-013 restatement). Final rows are guarded by a
-- trigger, which is set aside for this one change only.
ALTER TABLE "account_valuation" DISABLE TRIGGER account_valuation_keep_final;
--> statement-breakpoint
UPDATE "account_valuation" AS av
   SET app_cash = av.app_equity - coalesce((
         SELECT sum(CASE WHEN bv.mark IS NULL AND bv.quantity <> 0 THEN bv.cost_basis ELSE bv.market_value END)
           FROM "book_valuation" AS bv
          WHERE bv.account_id = av.account_id AND bv.session_date = av.session_date), 0)
 WHERE av.app_equity IS NOT NULL;
--> statement-breakpoint
UPDATE "account_valuation"
   SET close_status = 'final', close_source = 'at_close'
 WHERE final AND session_date < DATE '2026-12-02';
--> statement-breakpoint
UPDATE "account_valuation"
   SET final = false,
       close_status = 'provisional',
       provisional = jsonb_build_object(
         'asOf', as_of,
         'appEquity', app_equity,
         'brokerEquity', broker_equity,
         'difference', difference)
 WHERE final AND session_date >= DATE '2026-12-02';
--> statement-breakpoint
ALTER TABLE "account_valuation" ENABLE TRIGGER account_valuation_keep_final;
