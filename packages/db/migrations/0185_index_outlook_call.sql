CREATE TABLE "index_outlook_call" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"day" date NOT NULL,
	"index_id" text NOT NULL,
	"direction" text NOT NULL,
	"confidence" smallint NOT NULL,
	"reason" text,
	"entered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"entered_by" uuid,
	CONSTRAINT "index_outlook_call_index" CHECK ("index_outlook_call"."index_id" in ('spx', 'ndx')),
	CONSTRAINT "index_outlook_call_direction" CHECK ("index_outlook_call"."direction" in ('up', 'down')),
	CONSTRAINT "index_outlook_call_confidence" CHECK ("index_outlook_call"."confidence" in (55, 60, 65, 70, 75, 80)),
	CONSTRAINT "index_outlook_call_reason" CHECK (char_length("index_outlook_call"."reason") <= 500)
);
--> statement-breakpoint
ALTER TABLE "companion_fetch" DROP CONSTRAINT "companion_fetch_kind";--> statement-breakpoint
ALTER TABLE "index_outlook_call" ADD CONSTRAINT "index_outlook_call_entered_by_user_id_fk" FOREIGN KEY ("entered_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "index_outlook_call_day_uq" ON "index_outlook_call" USING btree ("day","index_id");--> statement-breakpoint
ALTER TABLE "companion_fetch" ADD CONSTRAINT "companion_fetch_kind" CHECK ("companion_fetch"."kind" in ('members', 'bars', 'filings', 'events', 'pattern_members', 'option_signals', 'pattern_scan', 'pattern_decay_due', 'research_export', 'trackb_sip', 'lab_runs', 'lab_symbol_bars', 'index_outlook_calls'));--> statement-breakpoint
-- Daily index outlook, the owner's pre-open call (ML spec v1.4 §6b, N793, ADR 0214).
-- A call is frozen at entry: the server stamps the time, and one entered at or
-- after the session's 09:30 New York open is refused whatever the caller sends.
CREATE FUNCTION index_outlook_call_stamp() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.entered_at := now();
  IF NEW.entered_at >= ((NEW.day::text || ' 09:30')::timestamp AT TIME ZONE 'America/New_York') THEN
    RAISE EXCEPTION 'a call for % must be entered before its 09:30 open', NEW.day
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER index_outlook_call_stamp BEFORE INSERT ON index_outlook_call
  FOR EACH ROW EXECUTE FUNCTION index_outlook_call_stamp();
--> statement-breakpoint
CREATE FUNCTION index_outlook_call_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  -- Only a deleted account's name is let go (entered_by set null); nothing else moves.
  IF TG_OP = 'UPDATE' AND NEW.entered_by IS NULL
     AND (NEW.id, NEW.day, NEW.index_id, NEW.direction, NEW.confidence, NEW.reason, NEW.entered_at)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.day, OLD.index_id, OLD.direction, OLD.confidence, OLD.reason, OLD.entered_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a pre-open call is frozen once entered'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER index_outlook_call_guard BEFORE UPDATE OR DELETE ON index_outlook_call
  FOR EACH ROW EXECUTE FUNCTION index_outlook_call_guard();
--> statement-breakpoint
-- An admin enters the call (the owner; the function checks again).
CREATE FUNCTION index_outlook_record_call(
  p_day date, p_index text, p_direction text, p_confidence smallint, p_reason text
) RETURNS timestamptz
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user uuid := app_current_user_id();
  v_at timestamptz;
BEGIN
  IF v_user IS NULL OR NOT is_platform_admin() THEN
    RAISE EXCEPTION 'only an admin can enter a pre-open call' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO index_outlook_call (day, index_id, direction, confidence, reason, entered_by)
  VALUES (p_day, p_index, p_direction, p_confidence, nullif(btrim(p_reason), ''), v_user)
  RETURNING entered_at INTO v_at;
  RETURN v_at;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION index_outlook_record_call(date, text, text, smallint, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION index_outlook_record_call(date, text, text, smallint, text) TO tm_app;
--> statement-breakpoint
-- Everyone signed in reads the calls beside the model's numbers; the worker hands them to the ML host.
GRANT SELECT ON TABLE index_outlook_call TO tm_app;
--> statement-breakpoint
GRANT SELECT ON TABLE index_outlook_call TO tm_secrets;
