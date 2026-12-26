ALTER TABLE "backtest_run" ADD COLUMN "vs_market" jsonb;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "vs_market_due" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "backtest_run" ADD COLUMN "vs_market_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "backtest_run_vs_market_due_idx" ON "backtest_run" USING btree ("vs_market_due") WHERE "backtest_run"."vs_market_due" is not null;--> statement-breakpoint
-- N883: the worker takes one due run at a time, across tenants. A claim holds it for ten minutes,
-- so a worker that dies hands it on; after p_max_attempts it stays "not computed".
CREATE FUNCTION claim_market_comparison(p_max_attempts integer)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF p_max_attempts NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'invalid queue arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE backtest_run AS r SET vs_market_due = NULL
   WHERE r.vs_market_due < now() AND r.vs_market_attempts >= p_max_attempts;

  RETURN QUERY
  UPDATE backtest_run AS r
     SET vs_market_due = now() + interval '10 minutes',
         vs_market_attempts = r.vs_market_attempts + 1
   WHERE r.id = (
           SELECT c.id FROM backtest_run AS c
            WHERE c.vs_market_due <= now() AND c.status = 'completed'
            ORDER BY c.vs_market_due DESC
            FOR UPDATE SKIP LOCKED
            LIMIT 1)
  RETURNING r.id, r.user_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_market_comparison(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_market_comparison(integer) TO tm_app;
--> statement-breakpoint
-- N883: filled in once, for the strategies with a run on paper now (Yong, 2026-12-26): the runs
-- whose figures stand (the newest of each set of inputs) of the version that is running, and each
-- strategy's newest run. Runs from before the SIP switch stay as they are.
UPDATE "backtest_run" SET "vs_market_due" = now()
 WHERE "id" IN (
   SELECT standing."id" FROM (
     SELECT DISTINCT ON (r."strategy_id", r."version_id", r."inputs" - 'capitalSource') r."id", r."created_at"
       FROM "backtest_run" AS r
      WHERE r."status" = 'completed'
        AND EXISTS (SELECT 1 FROM "strategy_runtime" AS t
                     WHERE t."strategy_id" = r."strategy_id" AND t."version_id" = r."version_id"
                       AND t."status" IN ('running', 'paused'))
      ORDER BY r."strategy_id", r."version_id", r."inputs" - 'capitalSource', r."created_at" DESC
   ) AS standing
   WHERE standing."created_at" >= '2026-12-05 14:46:17+00'
   UNION
   SELECT newest."id" FROM (
     SELECT DISTINCT ON (r."strategy_id") r."id", r."created_at"
       FROM "backtest_run" AS r
      WHERE r."status" = 'completed'
        AND EXISTS (SELECT 1 FROM "strategy_runtime" AS t
                     WHERE t."strategy_id" = r."strategy_id" AND t."status" IN ('running', 'paused'))
      ORDER BY r."strategy_id", r."created_at" DESC
   ) AS newest
   WHERE newest."created_at" >= '2026-12-05 14:46:17+00'
 );
