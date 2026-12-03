-- N555, ADR 0151: daily options volume per underlying, summed from each day's own chain snapshot.
-- Global public data: the worker (tm_secrets) replaces a day's rows; the app login may read them.
CREATE TABLE "option_volume_daily" (
	"underlying_id" uuid NOT NULL,
	"date" date NOT NULL,
	"call_volume" bigint NOT NULL,
	"put_volume" bigint NOT NULL,
	"total_volume" bigint NOT NULL,
	"contract_count" integer NOT NULL,
	"contracts_without_volume" integer NOT NULL,
	"stock_volume" bigint,
	"stock_volume_source" text,
	"source" text NOT NULL,
	"chain_as_of" timestamp with time zone NOT NULL,
	"chain_fetched_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "option_volume_daily_underlying_id_date_pk" PRIMARY KEY("underlying_id","date"),
	CONSTRAINT "option_volume_daily_source" CHECK ("option_volume_daily"."source" in ('cboe', 'opra', 'alpaca_indicative')),
	CONSTRAINT "option_volume_daily_stock_source" CHECK ("option_volume_daily"."stock_volume_source" is null or "option_volume_daily"."stock_volume_source" in ('alpaca_sip', 'alpaca_iex')),
	CONSTRAINT "option_volume_daily_total" CHECK ("option_volume_daily"."total_volume" = "option_volume_daily"."call_volume" + "option_volume_daily"."put_volume")
);
--> statement-breakpoint
ALTER TABLE "option_volume_daily" ADD CONSTRAINT "option_volume_daily_underlying_id_instrument_id_fk" FOREIGN KEY ("underlying_id") REFERENCES "public"."instrument"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "option_volume_daily_date_idx" ON "option_volume_daily" USING btree ("date");--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "option_volume_daily" TO tm_secrets;--> statement-breakpoint
GRANT SELECT ON "option_volume_daily" TO tm_app;