-- Pattern Lab P0 (requirements v0.1, N740, ADR 0205): the ML host lab_host row,
-- the artifact table (Core copy) and the new companion push kind.
CREATE TABLE "lab_artifact" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"source" text NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "lab_artifact_kind" CHECK ("lab_artifact"."kind" in ('status'))
);
--> statement-breakpoint
CREATE TABLE "lab_host" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"connection_id" uuid,
	"chosen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"chosen_by" uuid,
	CONSTRAINT "lab_host_one" CHECK ("lab_host"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "companion_push" DROP CONSTRAINT "companion_push_kind";--> statement-breakpoint
ALTER TABLE "lab_host" ADD CONSTRAINT "lab_host_connection_id_agent_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."agent_connection"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lab_host" ADD CONSTRAINT "lab_host_chosen_by_user_id_fk" FOREIGN KEY ("chosen_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lab_artifact_kind_idx" ON "lab_artifact" USING btree ("kind","made_at");--> statement-breakpoint
ALTER TABLE "companion_push" ADD CONSTRAINT "companion_push_kind" CHECK ("companion_push"."kind" in ('ml_run', 'ml_evaluation', 'ml_report', 'pattern_scan_result', 'pattern_decay', 'factor_coverage_report', 'study_register', 'study_results', 'lab_status'));--> statement-breakpoint
-- Pattern Lab (requirements v0.1, N740, ADR 0205). The artifacts live in the
-- Research Store (research migration 0007); this Core copy keeps the schema
-- the same in both, as for the study tables. An artifact is written once.
CREATE FUNCTION lab_artifact_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a Pattern Lab artifact is never rewritten'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER lab_artifact_guard BEFORE UPDATE ON lab_artifact
  FOR EACH ROW EXECUTE FUNCTION lab_artifact_guard();
--> statement-breakpoint
-- The research producer's paired companions and which one is the ML host:
-- every member's Pattern Lab page reads it, so it is a SECURITY DEFINER read
-- of versions and times only, never of tokens.
CREATE FUNCTION lab_host_candidates(p_user uuid)
  RETURNS TABLE (connection_id uuid, version text, platform text, seen_at timestamptz,
                 last_push_at timestamptz, chosen boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.connection_id, c.version, c.platform, c.seen_at, c.last_push_at,
         coalesce(h.connection_id = c.connection_id, false)
    FROM research_companion AS c
    JOIN agent_connection AS a ON a.id = c.connection_id
    LEFT JOIN lab_host AS h ON h.id = 1
   WHERE c.user_id = p_user AND a.revoked_at IS NULL
   ORDER BY c.seen_at DESC
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION lab_host_candidates(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lab_host_candidates(uuid) TO tm_app;
--> statement-breakpoint
-- Makes one of the producer's live companion pairings the ML host (§9 M1).
-- Only a platform admin may choose; the connection must be the producer's.
CREATE FUNCTION lab_choose_host(p_producer uuid, p_connection uuid, p_by uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM platform_admin WHERE user_id = p_by) THEN
    RAISE EXCEPTION 'only a platform admin chooses the ML host'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM research_companion AS c JOIN agent_connection AS a ON a.id = c.connection_id
     WHERE c.connection_id = p_connection AND c.user_id = p_producer
       AND a.revoked_at IS NULL AND a.scope = 'research_sync') THEN
    RAISE EXCEPTION 'that computer is not a paired companion of the research producer'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO lab_host (id, connection_id, chosen_at, chosen_by)
    VALUES (1, p_connection, now(), p_by)
    ON CONFLICT (id) DO UPDATE SET connection_id = excluded.connection_id,
      chosen_at = excluded.chosen_at, chosen_by = excluded.chosen_by;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION lab_choose_host(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lab_choose_host(uuid, uuid, uuid) TO tm_app;
--> statement-breakpoint
GRANT SELECT ON TABLE lab_host TO tm_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE lab_host TO tm_secrets;
--> statement-breakpoint
GRANT SELECT ON TABLE lab_artifact TO tm_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE lab_artifact TO tm_secrets;
