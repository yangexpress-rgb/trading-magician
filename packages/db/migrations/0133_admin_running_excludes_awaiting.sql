-- N462: a started state machine that still waits on Confirm Start has only
-- replayed its rows and placed no orders, so the admin's "N running" count no
-- longer counts it. Same test as the app's displayed status: an actively
-- executing strategy whose every live run is a state machine with no
-- `state.machine.confirmedAt` is awaiting confirmation, not running.
CREATE OR REPLACE FUNCTION admin_list_users()
  RETURNS TABLE (
    id uuid, email text, name text, created_at timestamptz, deleted_at timestamptz,
    locked_at timestamptz, is_admin boolean, plan_code text, strategies integer,
    running_strategies integer, last_seen_at timestamptz, invite_note text
  )
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM admin_check();
  RETURN QUERY
    SELECT u.id, u.email, u.name, u.created_at, u.deleted_at, u.locked_at,
           EXISTS (SELECT 1 FROM platform_admin a WHERE a.user_id = u.id),
           e.plan_code,
           (SELECT count(*)::int FROM strategy s WHERE s.user_id = u.id AND s.deleted_at IS NULL),
           (SELECT count(*)::int FROM strategy s
             WHERE s.user_id = u.id AND s.deleted_at IS NULL
               AND s.status IN ('under_testing', 'actively_executing')
               AND NOT (
                 s.status = 'actively_executing'
                 AND EXISTS (SELECT 1 FROM strategy_runtime ar
                              WHERE ar.strategy_id = s.id AND ar.status <> 'stopped')
                 AND NOT EXISTS (
                   SELECT 1 FROM strategy_runtime ar
                     LEFT JOIN strategy_version av ON av.id = ar.version_id
                    WHERE ar.strategy_id = s.id AND ar.status <> 'stopped'
                      AND NOT (coalesce(av.definition ->> 'form', '') = 'state_machine'
                               AND (ar.state -> 'machine' ->> 'confirmedAt') IS NULL)))),
           (SELECT max(se.updated_at) FROM "session" se WHERE se.user_id = u.id),
           (SELECT i.note FROM invite i WHERE i.claimed_by = u.id ORDER BY i.claimed_at DESC LIMIT 1)
      FROM "user" u
      LEFT JOIN entitlement e ON e.user_id = u.id
     ORDER BY u.created_at DESC;
END
$$;
