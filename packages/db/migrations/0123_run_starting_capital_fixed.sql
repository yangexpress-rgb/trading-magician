-- A run's starting capital never changes once it is started (N400, ADR 0125): its sizing,
-- limits and equity history are all measured from it, so a later edit would restate them.
CREATE FUNCTION strategy_runtime_starting_capital_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.starting_capital IS DISTINCT FROM OLD.starting_capital THEN
    RAISE EXCEPTION 'A run''s starting capital cannot change' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'strategy_runtime_starting_capital_fixed';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER strategy_runtime_starting_capital_fixed BEFORE UPDATE OF starting_capital
  ON "strategy_runtime" FOR EACH ROW EXECUTE FUNCTION strategy_runtime_starting_capital_fixed();
