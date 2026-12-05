CREATE TABLE "machine_close_decision" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"runtime_id" uuid NOT NULL,
	"decided_on" date NOT NULL,
	"from_state_id" text NOT NULL,
	"state_id" text NOT NULL,
	"kind" text NOT NULL,
	"reason" text,
	"row_id" text,
	"rows" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "machine_close_decision_close_uq" UNIQUE("runtime_id","decided_on"),
	CONSTRAINT "machine_close_decision_kind" CHECK ("machine_close_decision"."kind" in ('switch', 'stay'))
);
--> statement-breakpoint
ALTER TABLE "machine_close_decision" ADD CONSTRAINT "machine_close_decision_runtime_id_user_id_strategy_runtime_id_user_id_fk" FOREIGN KEY ("runtime_id","user_id") REFERENCES "public"."strategy_runtime"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- A state machine's decision at each close (N619, ADR 0165): tenant rows, kept as history.
CREATE TRIGGER machine_close_decision_set_updated_at BEFORE UPDATE ON "machine_close_decision"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
ALTER TABLE "machine_close_decision" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "machine_close_decision" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "machine_close_decision" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "machine_close_decision" TO tm_app;
