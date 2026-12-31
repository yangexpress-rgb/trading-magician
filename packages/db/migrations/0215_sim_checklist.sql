CREATE TABLE "sim_checklist_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"platform_id" uuid NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"message" text,
	"lease_expires_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sim_checklist_run_state" CHECK ("sim_checklist_run"."state" in ('waiting', 'running', 'done', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "sim_checklist_run" ADD CONSTRAINT "sim_checklist_run_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sim_checklist_run" ADD CONSTRAINT "sim_checklist_run_platform_fk" FOREIGN KEY ("platform_id","user_id") REFERENCES "public"."broker_connection"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sim_checklist_run_open_uq" ON "sim_checklist_run" USING btree ("platform_id") WHERE "sim_checklist_run"."state" in ('waiting', 'running');--> statement-breakpoint
CREATE TRIGGER sim_checklist_run_set_updated_at BEFORE UPDATE ON "sim_checklist_run"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
-- N965 (ADR 0247): a checklist run is its owner's only. The web asks for one; the worker claims it
-- (below), runs it on SIM accounts and writes the results. Nobody deletes one (only the platform's
-- removal does).
ALTER TABLE "sim_checklist_run" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sim_checklist_run" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "sim_checklist_run" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "sim_checklist_run" TO tm_app;
--> statement-breakpoint
-- Claims one waiting run (or a running one whose worker went away) on a TradeStation SIM
-- platform. Never a live platform: the checklist sends orders.
CREATE FUNCTION claim_sim_checklist(p_lease_seconds integer)
  RETURNS TABLE (claimed_id uuid, claimed_user uuid, claimed_platform uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF p_lease_seconds NOT BETWEEN 30 AND 3600 THEN
    RAISE EXCEPTION 'invalid queue arguments' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  RETURN QUERY
  UPDATE sim_checklist_run AS r
     SET state = 'running',
         lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         started_at = coalesce(r.started_at, now())
   WHERE r.id IN (
           SELECT s.id FROM sim_checklist_run AS s
             JOIN broker_connection AS c ON c.id = s.platform_id AND c.user_id = s.user_id
            WHERE c.environment = 'paper' AND c.provider = 'tradestation'
              AND (s.state = 'waiting'
                   OR (s.state = 'running' AND s.lease_expires_at < now()))
            ORDER BY s.created_at
            FOR UPDATE OF s SKIP LOCKED
            LIMIT 1)
  RETURNING r.id, r.user_id, r.platform_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_sim_checklist(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_sim_checklist(integer) TO tm_app;
