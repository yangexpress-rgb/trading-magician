# ADR 0163: Converting the hardcoded alerts into rules (step 5)

- **Status:** accepted
- **Date:** 2026-12-05
- **Design refs:** N613 (group 1), N614 (group 2). Error & notification rules brief v0.2 (Yong,
  2026-12-05, FOR BUILD; Drive 1eqhzu2OpOD1wzYcHv5zSUZib1KmoP3NJ) §2, §5, §9, §10 step 5; step 0
  inventory approved 2026-12-05 with D1–D6 as recommended; step 4 accepted 2026-12-05. Builds on
  ADR 0159, 0161 and 0162.

## Context

Step 2 made "Books over the account" a rule. The approved inventory lists nine group 1 behaviours
(rule-shaped) and seven group 2 behaviours (need a duration or the pause-runs consequence) that
were still hardcoded thresholds and notices.

## Decision (group 1, N613)

1. **Readings have a source.** Each reading names where it comes from: broker figures, the close,
   a platform or feed health check, the storage check, a run's options decision day, or a
   state-machine move. A rule reads one source and is judged when that source reports (§5); an
   edit can't mix sources (refused in words). New readings: short of buying power ($), drift at
   the close (flag), not responding (flag), storage used (%), days sat out as too wide and on the
   IV gate (days since the run last sold), rebalance stuck (flag).
2. **Subjects.** The engine judges an account, a run, a platform or feed, or the person (a
   system rule). An incident records its subject (`execution_incident.subject_id`, migration
   0154), so one rule keeps one open incident per subject. A run rule's incident carries the run
   and its account; a Hard error on a run can hold the account's entries or pause the run. A
   system rule only notifies and is seeded for the platform admin only.
3. **Seeds** (inserted once per person, missing ones only): Orders not yet sent exceed buying
   power (1.2, > $0), Exposure above 2× equity (1.3, invested > 200%), Account differs from the
   broker at the close (1.5), Database storage past 80% (1.6, admin), Options sat out as too wide
   to trade (1.7, ≥ 3 days), Options sat out on the IV gate (1.8, ≥ 3 days), Broker platform or
   data feed not responding (1.9), State-machine rebalance stuck (2.7, judged as a flag: the
   5-trading-day limit is the engine's own and shared with back tests). All notify only and close
   on their own, as the code did. Each keeps its old notice kind, so notification preferences
   still apply.
4. **Retired code.** The shortfall and drift incident kinds are no longer opened (any open one
   closes by upgrade; its rule re-opens it at the next evaluation if it still holds); the storage,
   sit-out, platform-down, feed-down and stuck-rebalance notices are the rules' incidents now. The
   Accounts card's "above 2×" badge goes (D1); the Margin badge stays for any account above 1×
   (1.4).

## Consequences

- A sit-out count resets on a day the run sells (it used to count every sit-out day of the run).
- A platform or feed is judged on every check, not only on a change of health; a first failed
  check is still not called down.
- Drift incidents open at the next final close after the upgrade, not at once.

## Group 2 (N614): the safety pauses as rules judged in code

The six safety pauses of inventory group 2 are rules too, but their detection and their pause
and resume stay in code: auto-resume (N283), the retry ladder and the incident kinds it keys on
are unchanged. Each pause reads its rule:

| Inventory | Rule                       | Band         | What can be edited                        |
| --------- | -------------------------- | ------------ | ----------------------------------------- |
| 2.1       | Broker silent              | Hard, pause  | name, words, wait (default 60 s)          |
| 2.2       | Alpaca throttling          | Hard, pause  | name, words, wait (default 5 minutes)     |
| 2.3       | Prices stale               | Notification | name, words (threshold is the strategy's) |
| 2.4       | Live prices lost           | Hard, pause  | name, words, wait (default 60 s)          |
| 2.5       | Every account feed stopped | Hard, pause  | name, words (60 s shared with failover)   |
| 2.6       | Account daily loss limit   | Hard, pause  | name, words (limit is the account's, D5)  |

- The code reads the person's wait through `codeRule(tx, userId, key)`; a wait must be 10 s to
  60 minutes. Code rules are always on; conditions, consequence and auto-close keep their seed
  values whatever an edit sends.
- The incidents they open keep their old kinds (`broker_disconnected`, `stale_data`,
  `feed_loss`, `account_feed`, `account_daily_loss`) and now carry the rule and band, so they list
  under the rule and count as its open incidents. Their resolve keeps its own terms.
- Resume terms are stated in words on the rule (D4), not editable.
