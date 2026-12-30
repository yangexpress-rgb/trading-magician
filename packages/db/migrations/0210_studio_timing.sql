CREATE TABLE "studio_timing" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"timing" jsonb NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_by" uuid,
	CONSTRAINT "studio_timing_one" CHECK ("studio_timing"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "studio_timing" ADD CONSTRAINT "studio_timing_changed_by_user_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- N949 (ADR 0239): the Studio's job times, the owner's to set on Patterns › Setup. No row reads as
-- the defaults. tm_app reads it, for the page and for the companion's hello; only
-- set_studio_timing changes it, and only for a platform admin.
GRANT SELECT ON TABLE studio_timing TO tm_app;
--> statement-breakpoint
CREATE FUNCTION set_studio_timing(p_timing jsonb) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM platform_admin WHERE user_id = app_current_user_id()) THEN
    RAISE EXCEPTION 'only a platform admin sets the Studio''s job times'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF jsonb_typeof(p_timing) IS DISTINCT FROM 'object' OR octet_length(p_timing::text) > 2000 THEN
    RAISE EXCEPTION 'the job times are one small object' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO studio_timing (id, timing, changed_at, changed_by)
    VALUES (1, p_timing, now(), app_current_user_id())
    ON CONFLICT (id) DO UPDATE SET timing = excluded.timing,
      changed_at = excluded.changed_at, changed_by = excluded.changed_by;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION set_studio_timing(jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION set_studio_timing(jsonb) TO tm_app;
