# Stop everything on live (TradeStation)

The written way to stop real-money trading, with the app up or down (v5 §3 item 9). The owner
practises it once before the first live order (v5 §6 item 3), on the simulator, and writes down
the date and how long each step took at the end of this page.

Work down the list and stop at the first step that works. Each step stops more than the one
before it.

## 1. The app is up: the account kill switch (seconds)

1. Open **Settings › Trading platforms**, find the TradeStation live account.
2. Press **Kill switch** and give a reason. Every run on the account pauses, every working app
   order there is cancelled, and nothing resumes by itself.
3. Check **Orders**: no working order left on the account. The account card says it is halted.

To stop every account at once, use the kill switch on **Orders** (all accounts).

## 2. The app is up but you don't trust it: turn off the live switch (about 1 minute)

1. In Railway, open the project, environment **staging**, service **live**.
2. Under Variables, delete `LIVE_TRADING_ENABLED` (or set it to anything but `true`). The
   service redeploys; until the switch is on again, live runs can only dry-run.
3. Or scale the **live** service to 0 replicas: nothing leaves for TradeStation at all. The
   worker, web, research and paper carry on.

Either way, live accounts stay held when the switch comes back on, until you resume them with
your password.

## 3. The app is down: at TradeStation itself (minutes)

The app cannot cancel anything while it is down, so go to TradeStation directly:

1. Sign in to TradeStation (web, desktop or mobile).
2. Cancel all open orders on the account.
3. If you want to be flat, close the positions the app opened. The app's book is on the run's
   page; positions you hold yourself (held outside the app) need not be touched.
4. If you cannot sign in, call TradeStation's trade desk and ask them to cancel all open orders
   on the account.

## 4. Cut the app off from the account

1. At TradeStation, remove the app's access (the connected application) from your profile.
   Every token the app holds stops working at once.
2. In the app, the platform shows as signed out; nothing can be sent until you sign in again.

## After any stop

- Leave the runs paused. Find out why before resuming; each live resume needs your password.
- Check reconciliation on the account: no mismatch, no order to settle under
  "Orders to check at TradeStation".
- Write down what happened.

## Drill record

| Date | Steps practised | Time taken | Notes |
| ---- | --------------- | ---------- | ----- |
|      |                 |            |       |
