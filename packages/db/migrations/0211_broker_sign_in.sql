CREATE TABLE "broker_sign_in" (
	"broker_connection_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"state_hash" text,
	"state_expires_at" timestamp with time zone,
	"redirect_uri" text,
	"code_key_id" text,
	"code_wrapped_key" "bytea",
	"code_iv" "bytea",
	"code_ciphertext" "bytea",
	"code_auth_tag" "bytea",
	"code_received_at" timestamp with time zone,
	"token_key_id" text,
	"token_wrapped_key" "bytea",
	"token_iv" "bytea",
	"token_ciphertext" "bytea",
	"token_auth_tag" "bytea",
	"signed_in_at" timestamp with time zone,
	"refreshed_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "broker_sign_in_status" CHECK ("broker_sign_in"."status" in ('waiting', 'code_received', 'signed_in', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "credential" ADD COLUMN "public_fields" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "broker_sign_in" ADD CONSTRAINT "broker_sign_in_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broker_sign_in" ADD CONSTRAINT "broker_sign_in_connection_fk" FOREIGN KEY ("broker_connection_id","user_id") REFERENCES "public"."broker_connection"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- N957 (ADR 0240): a key's public fields (a TradeStation client id) are read by the web app to
-- build the sign-in page's address. The value is also sealed with the rest.
GRANT SELECT (public_fields), UPDATE (public_fields) ON "credential" TO tm_app;
--> statement-breakpoint
CREATE TRIGGER broker_sign_in_set_updated_at BEFORE UPDATE ON "broker_sign_in"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
-- A platform's OAuth sign-in is its owner's only. tm_app (web and worker) writes every column and
-- reads only the plain ones; tm_secrets, held only by the worker's login, reads the sealed ones.
ALTER TABLE "broker_sign_in" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "broker_sign_in" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "broker_sign_in" TO tm_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
--> statement-breakpoint
GRANT SELECT (broker_connection_id, user_id, status, state_hash, state_expires_at, redirect_uri, code_key_id,
  code_received_at, token_key_id, signed_in_at, refreshed_at, last_error, created_at, updated_at)
  ON "broker_sign_in" TO tm_app;
--> statement-breakpoint
GRANT INSERT, UPDATE, DELETE ON "broker_sign_in" TO tm_app;
--> statement-breakpoint
GRANT SELECT (code_wrapped_key, code_iv, code_ciphertext, code_auth_tag, token_wrapped_key,
  token_iv, token_ciphertext, token_auth_tag) ON "broker_sign_in" TO tm_secrets;
--> statement-breakpoint
-- A platform that loses its key loses its sign-in too: the person removed the key, or the
-- account purge (ADR 0039) cleared it. The refresh token never outlives the key it was made with.
CREATE FUNCTION broker_sign_in_drop_with_key() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  IF NEW.credential_ref IS DISTINCT FROM OLD.credential_ref THEN
    DELETE FROM broker_sign_in WHERE broker_connection_id = NEW.id;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER broker_connection_sign_in_key AFTER UPDATE OF credential_ref ON broker_connection
  FOR EACH ROW EXECUTE FUNCTION broker_sign_in_drop_with_key();
--> statement-breakpoint
REVOKE ALL ON FUNCTION broker_sign_in_drop_with_key() FROM PUBLIC;
