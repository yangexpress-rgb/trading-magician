ALTER TABLE "option_daily_signal" ADD COLUMN "iv_basis" text;--> statement-breakpoint
ALTER TABLE "option_expiry_signal" ADD COLUMN "atm_iv_basis" text;--> statement-breakpoint
ALTER TABLE "option_daily_signal" ADD CONSTRAINT "option_daily_signal_iv_basis" CHECK ("option_daily_signal"."iv_basis" in ('primary', 'fallback'));--> statement-breakpoint
ALTER TABLE "option_expiry_signal" ADD CONSTRAINT "option_expiry_signal_atm_iv_basis" CHECK ("option_expiry_signal"."atm_iv_basis" in ('primary', 'fallback'));