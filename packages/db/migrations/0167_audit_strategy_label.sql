-- N684: the admin Audit log names the strategy an entry is about, "S00120-AD Name",
-- read when shown from the strategy itself (so a purge's "Deleted strategy" shows),
-- for entries on a strategy or on one of its runs. The return type grows a column,
-- so the function is dropped and made again with the same grants (0050).
DROP FUNCTION admin_audit_events(integer, timestamptz, text, uuid);--> statement-breakpoint
CREATE FUNCTION admin_audit_events(p_limit integer, p_before timestamptz, p_action text, p_user uuid)
  RETURNS TABLE (
    id uuid, occurred_at timestamptz, actor_type text, action text, resource_type text,
    resource_id uuid, user_id uuid, user_email text, context jsonb, strategy_label text
  )
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM admin_check();
  RETURN QUERY
    SELECT ev.id, ev.occurred_at, ev.actor_type::text, ev.action, ev.resource_type,
           ev.resource_id, ev.user_id, u.email, ev.context,
           nullif(concat_ws(' ', s.lab_number, s.name), '')
      FROM audit_event ev
      LEFT JOIN "user" u ON u.id = ev.user_id
      LEFT JOIN strategy_runtime r
        ON ev.resource_type = 'strategy_runtime' AND r.id = ev.resource_id
      LEFT JOIN strategy s
        ON s.id = CASE WHEN ev.resource_type = 'strategy' THEN ev.resource_id ELSE r.strategy_id END
     WHERE (p_before IS NULL OR ev.occurred_at < p_before)
       AND (p_action IS NULL OR p_action = '' OR ev.action LIKE replace(replace(p_action, '%', ''), '_', '\_') || '%')
       AND (p_user IS NULL OR ev.user_id = p_user)
     ORDER BY ev.occurred_at DESC, ev.id DESC
     LIMIT least(greatest(coalesce(p_limit, 100), 1), 500);
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION admin_audit_events(integer, timestamptz, text, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION admin_audit_events(integer, timestamptz, text, uuid) TO tm_app;
