-- A promising event is saved for the forward record by itself (discovery value design v2,
-- decision 2, N983, ADR 0253): when the ML host reports an event run whose screen it marked
-- promising, the cloud saves that run's event as the owner who asked for the run. Saved events
-- stay frozen (lab_saved_event_guard); an event saved by hand before is kept as it was.
CREATE FUNCTION lab_save_promising_event(p_run uuid, p_family text, p_definition jsonb, p_engine text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_by uuid;
  v_id uuid;
BEGIN
  SELECT r.requested_by INTO v_by FROM lab_run r JOIN lab_objective o ON o.id = r.objective_id
   WHERE r.id = p_run AND r.status = 'done' AND o.definition->'source'->>'kind' = 'event';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'only a finished event run''s event can be saved' USING ERRCODE = 'check_violation';
  END IF;
  SELECT id INTO v_id FROM lab_saved_event WHERE run_id = p_run;
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;
  INSERT INTO lab_saved_event (run_id, family, definition, engine, saved_by)
  VALUES (p_run, p_family, p_definition, p_engine, v_by) RETURNING id INTO v_id;
  RETURN v_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION lab_save_promising_event(uuid, text, jsonb, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lab_save_promising_event(uuid, text, jsonb, text) TO tm_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lab_save_promising_event(uuid, text, jsonb, text) TO tm_secrets;
