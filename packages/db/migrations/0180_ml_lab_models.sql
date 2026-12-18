-- N766 (ADR 0212, ADR 0086 amended): LightGBM series trained in Pattern Lab on the ml_v1 store.
-- A lab run serves a date range (serves_to); lab models stay out of the snapshot pipeline (source); experimental series stay out of the picker (stage).
ALTER TABLE "ml_model" DROP CONSTRAINT "ml_model_key";--> statement-breakpoint
ALTER TABLE "ml_model_run" ADD COLUMN "serves_to" date;--> statement-breakpoint
ALTER TABLE "ml_model" ADD COLUMN "source" text DEFAULT 'registry' NOT NULL;--> statement-breakpoint
ALTER TABLE "ml_model" ADD COLUMN "stage" text DEFAULT 'promoted' NOT NULL;--> statement-breakpoint
ALTER TABLE "ml_model" ADD COLUMN "feature_version" text;--> statement-breakpoint
ALTER TABLE "ml_model_run" ADD CONSTRAINT "ml_model_run_serves" CHECK ("ml_model_run"."serves_to" is null or "ml_model_run"."serves_to" >= "ml_model_run"."prediction_date");--> statement-breakpoint
ALTER TABLE "ml_model" ADD CONSTRAINT "ml_model_source" CHECK ("ml_model"."source" in ('registry', 'lab'));--> statement-breakpoint
ALTER TABLE "ml_model" ADD CONSTRAINT "ml_model_stage" CHECK ("ml_model"."stage" in ('experimental', 'promoted'));--> statement-breakpoint
ALTER TABLE "ml_model" ADD CONSTRAINT "ml_model_key" CHECK ("ml_model"."model_key" ~ '^[a-z0-9_]+(-[a-z0-9_]+)*$');--> statement-breakpoint
-- A run stays frozen, except that an active run may serve later days (ADR 0212: the daily
-- stage extends the month's run; stored predictions are never rewritten).
CREATE OR REPLACE FUNCTION ml_model_run_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'model runs are never deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status = 'active' AND NEW.status = 'superseded'
     AND (to_jsonb(NEW) - 'status' - 'superseded_at') = (to_jsonb(OLD) - 'status' - 'superseded_at') THEN
    NEW.superseded_at := coalesce(NEW.superseded_at, now());
    RETURN NEW;
  END IF;
  IF OLD.status = 'active' AND NEW.status = 'active'
     AND NEW.serves_to > coalesce(OLD.serves_to, OLD.prediction_date)
     AND (to_jsonb(NEW) - 'serves_to') = (to_jsonb(OLD) - 'serves_to') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a model run can only change from active to superseded, or serve later days'
    USING ERRCODE = 'insufficient_privilege';
END
$$;--> statement-breakpoint
INSERT INTO ml_model (model_key, name, universe, feature_set, feature_set_version, label, algorithm, status, snapshots_from, source, stage, feature_version)
VALUES
  ('ml_v1-lgbm-xs5-sp500', 'LightGBM 5-day relative return (S&P 500)', 'sp500', '["ml_v1"]'::jsonb, 1,
   '{"kind":"y_fwd_ret_5_xs","horizonTradingDays":5,"entry":"open of t+1","exit":"close of t+5","relativeTo":"universe median that day"}'::jsonb,
   'lightgbm', 'registered', '2016-01-04', 'lab', 'experimental', 'ml_v1'),
  ('ml_v1-lgbm-xs5-sp500-noix', 'LightGBM 5-day relative return, no interactions (S&P 500)', 'sp500', '["ml_v1","-ix_*"]'::jsonb, 1,
   '{"kind":"y_fwd_ret_5_xs","horizonTradingDays":5,"entry":"open of t+1","exit":"close of t+5","relativeTo":"universe median that day"}'::jsonb,
   'lightgbm', 'registered', '2016-01-04', 'lab', 'experimental', 'ml_v1')
ON CONFLICT (model_key) DO NOTHING;
