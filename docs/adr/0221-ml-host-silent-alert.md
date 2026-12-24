# ADR 0221: Telling the admin when the ML host goes silent before a scheduled run

- **Status:** accepted
- **Date:** 2026-12-23
- **Design refs:** N810; design doc §16.9. Uses the error and notification rules of ADR 0159 and the
  ML host of ADR 0205.

## Context

One computer, the ML host, makes the index outlook at three fixed times of a trading day. With
FileVault on, its companion starts after a restart only once someone has logged in. On 2026-12-23 a
macOS update restarted it at 2:14 PM and someone happened to log in a minute later. Had nobody done
so, the 4:31 PM and 9:30 PM runs would have been missed and the app would have said nothing.

## Decision

1. **A system rule, `ml_host_silent`,** seeded for the platform admin like the storage rule: a
   notification when the host has not contacted the app for more than 15 minutes. The admin can
   change the minutes or turn it off in Settings.
2. **When it is judged.** Every minute, on trading days only, from 30 minutes before each scheduled
   run (9:10 AM, 31 minutes after the close, 9:30 PM New York) to 20 minutes after it was due.
3. **One notice per outage and one when it ends.** The incident stays open until the host is back,
   also across windows, so a long outage is reported once. An open incident is followed between
   windows too, so the return is said at once. The return notice is new for a rule
   (`returnNotice`); other rules still close quietly.
4. **What counts as contact.** Any authenticated call by the companion (`last_used_at`, kept to the
   minute). It asks for work every 5 minutes. No companion change is needed.
5. **The subject is the role, not the computer:** moving the host to another computer ends the
   outage.

## Consequences

- Notifications are in the app only: the admin sees one with the app open. Reaching a phone needs
  one of these, and neither is built:
  - **Email.** The web app can already send mail over SMTP, but staging has no mail provider. It
    needs an account with one (Resend is what `docs/deploy.md` describes), a sending domain with
    its DNS records, the two mail settings on the worker, and a small change to send this notice.
  - **Push.** It needs a service worker, a key pair, a table of subscribed devices, a sender in the
    worker, and the owner's permission on the phone. On an iPhone the app must first be added to
    the Home Screen.
- The companion runs its jobs one after another. A single job that works for more than 15 minutes
  without calling the app, close to a run, would read as silence.
- If the app itself can't be reached, the host can't contact it either and the notice is about the
  host.

## Amendment 2026-12-24 (N832)

The 9:30 PM run has stopped (ADR 0222), so the watch covers the runs at 9:10 AM, 3:50 PM (12:50 PM on a
half day) and 31 minutes after the close. A host that goes silent at night is reported from 8:40 AM on the
next trading day.
