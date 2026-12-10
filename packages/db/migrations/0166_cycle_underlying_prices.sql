-- N675 (ADR 0187): while Orders or Cycles is open (order_price_view), the
-- worker also prices the underlyings of the person's open options cycles, so
-- the Cycles list's ladder reads a regular-session last trade or, after the
-- close, the official close (watch_quote.last), never an after-hours mark.
CREATE OR REPLACE FUNCTION watch_list_demand(p_seconds integer)
  RETURNS TABLE (watcher uuid, symbol text)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF p_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'invalid demand window' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
  SELECT i.user_id, i.symbol
    FROM watch_list_item AS i
    JOIN watch_list_view AS v ON v.user_id = i.user_id
    JOIN "user" AS u ON u.id = i.user_id
   WHERE v.viewed_at > now() - make_interval(secs => p_seconds)
     AND u.deleted_at IS NULL
  UNION
  SELECT o.user_id, ins.symbol
    FROM order_intent AS o
    JOIN order_price_view AS ov ON ov.user_id = o.user_id
    JOIN "user" AS u ON u.id = o.user_id
    JOIN instrument AS ins ON ins.id = o.instrument_id
    JOIN strategy_runtime AS r ON r.id = o.runtime_id
   WHERE ov.viewed_at > now() - make_interval(secs => greatest(p_seconds, 90))
     AND u.deleted_at IS NULL
     AND ins.asset_class IN ('stock', 'etf')
     AND (r.status <> 'stopped' OR o.created_at > now() - interval '7 days')
  UNION
  -- N675: the underlyings of options cycles still open, for the Cycles
  -- list's price ladder (stopped runs' held cycles too: brief §3 rule 5).
  SELECT o.user_id, und.symbol
    FROM order_intent AS o
    JOIN order_price_view AS ov ON ov.user_id = o.user_id
    JOIN "user" AS u ON u.id = o.user_id
    JOIN instrument AS ins ON ins.id = o.instrument_id
    JOIN instrument AS und ON und.id = ins.underlying_id
    JOIN strategy_cycle AS c ON c.id = o.cycle_id
   WHERE ov.viewed_at > now() - make_interval(secs => greatest(p_seconds, 90))
     AND u.deleted_at IS NULL
     AND ins.asset_class = 'option'
     AND und.asset_class IN ('stock', 'etf')
     AND c.status IN ('entry_working', 'open', 'exit_working');
END
$$;
