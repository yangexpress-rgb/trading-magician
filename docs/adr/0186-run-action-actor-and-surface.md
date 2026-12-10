# ADR 0186: Who acted on a run, through what, and when

- **Status:** accepted
- **Date:** 2026-12-09
- **Design refs:** Yong 2026-12-09, "Unpause record — who acted, and making the actor record
  clear"; N672. Builds on ADR 0185 (Pause and Unpause by a person, N671).

## Context

On Dec 9 S00120-AD was paused at 12:23 PM ET from a desktop browser and unpaused at 12:30 PM ET.
The status history said "Unpaused … by You", which could not tell the two apart. The staging
HTTP logs showed the unpause came from an iPhone through `/resume` (the phone Home cockpit's
Resume), a different device and address from the pause, but the app's own record held neither
the person's name nor the device, and the logs keep no session id. Several people can use the
same account, so "You" says nothing about who acted.

## Decision

1. **The record.** Every run action a person starts — start, pause, keep paused, unpause, resume
   of the app's pause, stop — writes `context.actor` on its audit record: the signed-in person's id
   and member ID (identifiers only, §16.2; the display name is read when shown, so a purge leaves
   no name behind) and the request's **surface**. The record's `occurred_at` is the time, shown
   to the second with the zone.
2. **Surface.** The app's own pages send `x-tm-client: web` and `x-tm-display: installed|browser`
   with every `/api/v1` call (the installed app is read from the top window's display mode, so
   the tab host's frames count). The server derives `{surface, device, client}`: web app,
   installed app, or another client (any request without the header), the device kind (phone,
   tablet, desktop) and a short client description ("Safari on iPhone"). No IP address and no
   full user agent are kept.
3. **New actions.** Keep paused on a run the app paused is `strategy.run_kept_paused` (with the
   app's reason). A person's resume of the app's pause is `strategy.run_resumed`, beside the
   existing `runtime.resumed`. Start and stop records gain the account name(s).
4. **The app's actions.** Records with actor type `system` (incident auto-pauses, plan-limit
   pauses, automatic resumes, a run that stops itself) are the app's, with their reason.
5. **One source.** The strategy's Status history is read from the same audit records
   (`runHistoryOf`): each run action reads "Paused on <account> · <time to the second>" with
   "By Yong (U0001) · Installed app on phone (Safari on iPhone)" under it, or "By the app — <reason>".
   A start or stop is folded under the status change written in the same transaction. The admin
   Audit log's By column shows the same person and surface, or "The app" with the reason; times
   are to the second with the zone.

## Consequences

- Records written before N672 have no surface; they show "surface not recorded" and name the
  account's owner.
- Two people signed in to the same login still record the same name; the surface and device
  tell their devices apart. Separate logins per person are what names them apart.
- App pauses that write no audit record today (the account kill switch and an account halt
  pause runs in bulk) do not appear per run in the Status history.

## Amendment (N684, 2026-12-10)

Every audit record about a strategy (`resource_type = 'strategy'`) or one of its runs
(`'strategy_runtime'`) now also keeps the strategy's own S number under
`context.strategyCode` ("S00120-AD"), added by `recordAudit` itself so no writer can forget it.
It is an identifier only: the strategy's name is read when shown (Core migration 0167 gives
`admin_audit_events` a `strategy_label` column joined from the strategy, or the run's strategy),
so a purge's "Deleted strategy" shows and no name is left in the log. The admin Audit log's
Details open with "strategy: S00120-AD Name", so the cross-strategy log can be searched by the
code people use; older records show the label too, read through their resource.
