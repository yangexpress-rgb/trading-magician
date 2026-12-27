"""A discovery run's inputs before and after a change of the daily bars (N896, ADR 0227).

    python -m lab.compare_bars --old OLD_DSN --new NEW_DSN --run-id RUN [--new-run-id COPY]
        [--old-run-id COPY] [--search] [--out FILE]

``--old`` and ``--new`` are two copies of the companion's research database, the second after the store's
bars were copied into it. ``--run-id`` is a stored run (Run 8) in both; ``--new-run-id`` the same run labelled
again in the new one (labels are a run's own rows, so a stored run's are never touched).
``--old-run-id`` is the run labelled again in the old one too: the stored labels can rest on older bars still. Reads only.

T3 for a discovery run across a change of bars (the reviewer, 2026-12-26 NY; docs/tolerances.md). Gated:

- features: at least 99.9% of the values of every column, ranks and market context included, the same within
  0.1% (0.000001 near zero), over the member-days both sides hold in the run's search period;
- labels: at least 99.9% the same win or loss with the same exit day;
- the same rules hold up (``--search``: the run again on the new data).

A share below 99.9% still passes when the store's corrections explain the whole shortfall: every value that
differs is put down to the copied bars it rests on (``lab.bar_prior``), by cause. Three causes explain it: a
corrected company's bars, a volume correction (for a column that reads volume) and a dividend re-adjustment.
Another price correction is counted apart and explains nothing by itself; so is what rests on no copied bar.

Across a change of the member list (N904) a rank also moves because the day's members changed ("members").
That explains it only while every rank on the new side is the one its own day's members give, so all of them
are worked out again here from the stored features and any other value stops the comparison.
Reported, not gated: the share of trials equal, the fingerprint, and exact yes or no.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
from concurrent.futures import ProcessPoolExecutor
from multiprocessing import get_context
from typing import Any

import numpy as np

from .db import GROUP, LIBRARY_VERSION, _NAN_ARRAY, fingerprint, finished_store, load_dataset, load_spec, members_view
from .engine import run_discovery
from .stability import held_up, ledger_rows, rule_mask, rules_match, same_trial
from .tolerances import settings as tolerance_settings

#: A difference is put down to the first of these its bars show; "other" is not among the causes that explain it.
CAUSES = ("other", "company", "members", "volume", "readjustment")
#: How far back a feature reads: a year of sessions, with room.
REACH_DAYS = 400
UNEXPLAINED = len(CAUSES)
#: Each replaced bar with its cause; for another price correction also whether its volume and its close moved.
PRIOR = ("select instrument_id::text, day, cause, before[5] is distinct from after[5], before[4] is distinct from after[4] "
         "from lab.bar_prior where bar_size = '1d' and cause <> 'new'")


def differ(a: np.ndarray, b: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """(beyond T3's feature tolerance, different at all), value by value; two missing values are the same."""
    t = tolerance_settings()["t3"]
    a, b = a.astype(np.float64), b.astype(np.float64)
    na, nb = np.isnan(a), np.isnan(b)
    with np.errstate(invalid="ignore"):
        d = np.abs(a - b)
        far = (d > t["featureAbs"]) & (d > t["featureRel"] * np.maximum(np.abs(a), np.abs(b)))
        off = a != b
    one = na != nb
    both = na & nb
    return (far & ~both) | one, (off & ~both) | one


class Corrections:
    """The days whose bars a copy replaced, per instrument and cause. Every price change of a stock whose own
    history was corrected is that company's.

    A day of another price correction can carry a volume correction too. A column that reads volume rests on that
    one, and on the price only where the close moved (dollar volume reads no other price)."""

    def __init__(self, rows: list[tuple[str, dt.date, str, bool, bool]]):
        prices: dict[tuple[str, str], set[int]] = {}
        volumes: dict[tuple[str, str], set[int]] = {}
        companies = {inst for inst, _, cause, _, _ in rows if cause == "company"}
        for inst, day, cause, volume, close in rows:
            named = "company" if cause == "other" and inst in companies else cause
            at = day.toordinal()
            if named != "volume":
                prices.setdefault((inst, named), set()).add(at)
            if named != "other" or close:
                volumes.setdefault((inst, named), set()).add(at)
            if named == "other" and volume:
                volumes.setdefault((inst, "volume"), set()).add(at)
        self.days = [
            {inst: [np.array(sorted(by.get((inst, c), ())), dtype=np.int64) for c in CAUSES] for inst in {i for i, _ in by}}
            for by in (prices, volumes)
        ]

    def between(self, inst: str, first: np.ndarray, last: np.ndarray, volume: bool = False, company_since: int | None = None) -> np.ndarray:
        """Per row the first cause with a corrected day in [first, last]; UNEXPLAINED where there is none. A
        volume correction counts only for what reads volume. ``company_since`` lets a corrected company's bars
        reach further: some features (RSI) remember a stock's whole history."""
        out = np.full(len(first), UNEXPLAINED)
        held = self.days[int(volume)].get(inst)
        if held is None:
            return out
        for c in reversed(range(len(CAUSES))):
            since = np.full(len(first), company_since) if company_since is not None and CAUSES[c] == "company" else first
            hit = np.searchsorted(held[c], last, "right") > np.searchsorted(held[c], since, "left")
            out[hit] = c
        return out


def _year(conn: Any, year: int, first: str, last: str, own: int, rank: int) -> tuple[dict[tuple[str, int], int], np.ndarray, np.ndarray]:
    rows = conn.execute(
        f"""select f.instrument_id::text, f.day, {_NAN_ARRAY.format(col='f.v')}, {_NAN_ARRAY.format(col='r.v')}
              from lab.feature f
              left join lab.feature_rank r on r.instrument_id = f.instrument_id and r.bar_size = '1d'
                   and r.version = f.version and r.day = f.day
             where f.bar_size = '1d' and f.version = %s and f.day between %s and %s
               and extract(year from f.day) = %s
               and exists (select 1 from {members_view(conn)} p where p.group_id = %s and p.instrument_id = f.instrument_id
                              and p.from_date <= f.day and (p.to_date is null or f.day < p.to_date))
             order by f.day, f.instrument_id""",
        (LIBRARY_VERSION, first, last, year, GROUP),
    ).fetchall()
    at = {(i, d.toordinal()): k for k, (i, d, _, _) in enumerate(rows)}
    X = np.full((len(rows), own + rank), np.nan, dtype=np.float32)
    for k, (_, _, fv, rv) in enumerate(rows):
        X[k, :own] = fv[:own]
        if rv is not None:
            X[k, own:] = rv[:rank]
    keys = np.array([d.toordinal() for _, d, _, _ in rows], dtype=np.int64)
    return at, X, keys


def day_ranks(own: np.ndarray, least: int = 20) -> np.ndarray:
    """One day's ranks by column, as the companion works them out (``crossRanks``, packages/domain): the
    lowest value 0, the highest 1, ties at their mean place, a missing value none; too few values, none."""
    out = np.full(own.shape, np.nan, dtype=np.float32)
    for j in range(own.shape[1]):
        known = np.flatnonzero(~np.isnan(own[:, j]))
        if len(known) < least:
            continue
        ordered = np.sort(own[known, j])
        low, high = np.searchsorted(ordered, own[known, j], "left"), np.searchsorted(ordered, own[known, j], "right") - 1
        out[known, j] = (low + high) / 2 / (len(known) - 1)
    return out


def member_list(conn: Any) -> set[tuple[str, str, str | None]]:
    """The priced periods a run reads: instrument, first day, end."""
    return {tuple(r) for r in conn.execute(
        f"select instrument_id::text, from_date::text, to_date::text from {members_view(conn)} "
        "where group_id = %s and instrument_id is not null", (GROUP,)).fetchall()}


def compare_features(old: Any, new: Any, first: str, last: str) -> dict[str, Any]:
    manifest = new.execute("select key, kind from lab.column_manifest where version = %s order by idx", (LIBRARY_VERSION,)).fetchall()
    own = [k for k, kind in manifest if kind == "own"]
    rank = [k for k, kind in manifest if kind == "rank"]
    market = [k for k, kind in manifest if kind == "market"]
    under = np.array([own.index(k.split(":", 1)[1]) for k in rank], dtype=np.int64)
    reads_volume = np.array(["rel_vol" in k or "dollar_vol" in k for k in own + rank])
    fixes = Corrections(new.execute(PRIOR).fetchall())
    context = [r[0] for r in new.execute(
        "select instrument_id::text from lab.context_symbol union select id::text from companion.instrument where symbol in ('SPY', 'QQQ', 'VIX')"
    ).fetchall()]
    counts = {"rows": 0, "values": 0, "beyond": 0, "different": 0, "only_old": 0, "only_new": 0,
              "own_beyond": 0, "ranks_checked": 0, "ranks_wrong": 0}
    # Who is in on a day changes with the list, or with a company's bars.
    came = "company" if member_list(old) == member_list(new) else "members"
    moved_by: list[np.ndarray] = []
    causes = np.zeros(len(CAUSES) + 1, dtype=np.int64)
    columns: dict[str, int] = dict.fromkeys(own + rank + market, 0)
    examples: list[str] = []
    mkt = []
    for conn in (old, new):
        mkt.append({d.toordinal(): np.asarray(v, dtype=np.float32)[: len(market)] for d, v in conn.execute(
            f"select day, {_NAN_ARRAY.format(col='v')} from lab.market where bar_size = '1d' and version = %s and day between %s and %s",
            (LIBRARY_VERSION, first, last)).fetchall()})
    for year in range(int(first[:4]), int(last[:4]) + 1):
        at_old, X_old, _ = _year(old, year, first, last, len(own), len(rank))
        at_new, X_new, day_new = _year(new, year, first, last, len(own), len(rank))
        if came == "members":
            for d in np.unique(day_new):
                m = day_new == d
                again, stored = day_ranks(X_new[m][:, under]), X_new[m, len(own):]
                counts["ranks_checked"] += again.size
                counts["ranks_wrong"] += int((~((again == stored) | (np.isnan(again) & np.isnan(stored)))).sum())
        shared = [k for k in at_old if k in at_new]
        counts["only_old"] += len(at_old) - len(shared)
        counts["only_new"] += len(at_new) - len(shared)
        if not shared:
            continue
        inst = np.array([i for i, _ in shared])
        day = np.array([d for _, d in shared], dtype=np.int64)
        before, after = X_old[[at_old[k] for k in shared]], X_new[[at_new[k] for k in shared]]
        beyond, off = differ(before, after)
        counts["own_beyond"] += int(beyond[:, :len(own)].sum())
        gap = np.abs(after[:, len(own):] - before[:, len(own):])
        moved_by.append(gap[beyond[:, len(own):] & ~np.isnan(gap)])
        # Own columns rest on the stock's own bars.
        why = np.full((2, len(shared)), UNEXPLAINED)
        for i in np.unique(inst[off.any(axis=1)]):
            m = inst == i
            for v in (0, 1):
                why[v, m] = fixes.between(i, day[m] - REACH_DAYS, day[m], volume=bool(v), company_since=0)
        cause = why[reads_volume.astype(int)].T
        # A rank rests on the day's members: on those whose own value moved, or who joined or left the day.
        joined = {d for _, d in set(at_old) ^ set(at_new)}
        for d in np.unique(day[beyond[:, len(own):].any(axis=1)]):
            m = day == d
            for j, u in enumerate(under):
                moved = why[int(reads_volume[u]), m & off[:, u]]
                best = int(moved.min()) if len(moved) and moved.max() < UNEXPLAINED else UNEXPLAINED
                cause[m, len(own) + j] = CAUSES.index(came) if int(d) in joined else best
        causes += np.bincount(cause[beyond], minlength=len(CAUSES) + 1)
        counts["rows"] += len(shared)
        counts["values"] += beyond.size
        counts["beyond"] += int(beyond.sum())
        counts["different"] += int(off.sum())
        for j, k in enumerate(own + rank):
            columns[k] += int(beyond[:, j].sum())
        for r, c in np.argwhere(beyond & (cause == UNEXPLAINED))[: max(0, 20 - len(examples))]:
            examples.append(f"{inst[r]} {dt.date.fromordinal(int(day[r]))} {(own + rank)[c]}")
        # Market context: one value a day, read by every member of the day.
        days, members = np.unique(day, return_counts=True)
        nan = np.full(len(market), np.nan, dtype=np.float32)
        b, o = differ(np.array([mkt[0].get(int(d), nan) for d in days]), np.array([mkt[1].get(int(d), nan) for d in days]))
        counts["values"] += int(members.sum()) * len(market)
        counts["beyond"] += int((b * members[:, None]).sum())
        counts["different"] += int((o * members[:, None]).sum())
        for j, k in enumerate(market):
            columns[k] += int((b[:, j] * members).sum())
        if b.any():
            by = np.min([fixes.between(i, days - REACH_DAYS, days) for i in context], axis=0)
            for r, c in np.argwhere(b):
                causes[by[r]] += int(members[r])
                if by[r] == UNEXPLAINED and len(examples) < 20:
                    examples.append(f"{dt.date.fromordinal(int(days[r]))} {market[c]}")
    ranks = np.concatenate(moved_by) if moved_by else np.zeros(0, dtype=np.float32)
    if len(ranks):
        counts["rank_moves"] = {"median": float(np.median(ranks)), "p99": float(np.quantile(ranks, 0.99)), "most": float(ranks.max())}
    return {**counts, "same_list": came == "company", "by_cause": {**dict(zip(CAUSES, map(int, causes))), "unexplained": int(causes[UNEXPLAINED])},
            "columns": {k: n for k, n in columns.items() if n}, "unexplained_examples": examples}


def compare_labels(old: Any, new: Any, run_id: str, new_run_id: str) -> dict[str, Any]:
    """The two runs' labels: the same win or loss and exit day; how many returns differ beyond 0.1%, not gated."""
    def read(conn: Any, run: str) -> dict[tuple[str, dt.date], tuple[dt.date, float, bool]]:
        return {(i, d): (e, float(r), w) for i, d, e, r, w in conn.execute(
            "select l.instrument_id::text, l.day, l.exit_day, l.ret, l.win from lab.label l where l.run_id = %s "
            f"and exists (select 1 from {members_view(conn)} p where p.group_id = %s and p.instrument_id = l.instrument_id "
            "and p.from_date <= l.day and (p.to_date is null or l.day < p.to_date))", (run, GROUP)).fetchall()}

    a, b = read(old, run_id), read(new, new_run_id)
    fixes = Corrections(new.execute(PRIOR).fetchall())
    shared = a.keys() & b.keys()
    off = [k for k in shared if a[k][0] != b[k][0] or a[k][2] != b[k][2]]
    causes = np.zeros(len(CAUSES) + 1, dtype=np.int64)
    for i, d in off:
        last = max(a[(i, d)][0], b[(i, d)][0]).toordinal()
        causes[fixes.between(i, np.array([d.toordinal()]), np.array([last]))[0]] += 1
    rel = tolerance_settings()["t3"]["featureRel"]
    return {"labels": len(shared), "differ": len(off), "only_old": len(a.keys() - shared), "only_new": len(b.keys() - shared),
            "returns_beyond": sum(abs(a[k][1] - b[k][1]) > rel for k in shared),
            "exact": a == b,
            "by_cause": {**dict(zip(CAUSES, map(int, causes))), "unexplained": int(causes[UNEXPLAINED])}}


def search(dsn: str, run_id: str, spec: dict[str, Any]) -> dict[str, Any]:
    """The run's search on one database: its trials, the rules that hold up and the data's fingerprint."""
    import psycopg  # noqa: PLC0415

    obj = spec["objective"]
    with psycopg.connect(dsn, autocommit=True) as conn, finished_store(conn):
        ds = load_dataset(conn, run_id, obj["searchFrom"], obj["searchTo"])
    ds.horizon = int(obj["win"]["sessions"])
    _, ledger = run_discovery(ds, int(spec["seed"]), int(spec["trialCap"]), int(spec["maxConditions"]))
    rules = [[{"column": x["column"], "side": x["side"], "q": x["q"]} for x in c["atoms"]] for c in held_up(ledger.tested)]
    return {"rows": ledger_rows(ledger, ds.columns), "holdUp": rules, "fingerprint": fingerprint(ds, spec)}


def trials_same(a: list[tuple[Any, ...]], b: list[tuple[Any, ...]]) -> int:
    """How many trials both searches tried with the same figures (T3), wherever each came in its order."""
    waiting: dict[str, list[tuple[Any, ...]]] = {}
    for row in b:
        waiting.setdefault(repr(row[1:4]), []).append(row[4:])
    same = 0
    for row in a:
        left = waiting.get(repr(row[1:4]), [])
        for k, other in enumerate(left):
            if same_trial(row[4:], other):
                del left[k]
                same += 1
                break
    return same


def verdict(what: str, total: int, off: int, by_cause: dict[str, int], needed: float) -> dict[str, Any]:
    share = 1 - off / total if total else 1.0
    met = share >= needed
    left, other = by_cause["unexplained"], by_cause["other"]
    passed = met or left + other == 0
    if met:
        how = ""
    elif passed:
        what_explains = "The changed member list explains" if by_cause.get("members") else "The store's corrections explain"
        how = f" {what_explains} the whole shortfall."
    else:
        how = f" Not explained by the store's corrections: {left}, and {other} that rest on another price correction."
    return {"passed": passed, "met": met, "share": share,
            "line": f"{'PASSES' if passed else 'STOPS'} on T3: {total - off} of {total} {what} the same ({share:.4%}, at least {needed:.1%} asked).{how}"}


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.compare_bars")
    p.add_argument("--old", default=os.environ.get("TM_COMPARE_OLD"))
    p.add_argument("--new", default=os.environ.get("TM_COMPARE_NEW"))
    p.add_argument("--run-id", required=True)
    p.add_argument("--new-run-id")
    p.add_argument("--old-run-id", help="the old copy's labels to compare, where the run was labelled again there too")
    p.add_argument("--search", action="store_true", help="run the search again on the new data")
    p.add_argument("--out")
    a = p.parse_args(argv)
    if not a.old or not a.new:
        p.error("--old and --new are needed (or TM_COMPARE_OLD and TM_COMPARE_NEW)")
    import psycopg  # noqa: PLC0415

    t = tolerance_settings()["t3"]
    old_run, new_run = a.old_run_id or a.run_id, a.new_run_id or a.run_id
    with psycopg.connect(a.old, autocommit=True) as old, psycopg.connect(a.new, autocommit=True) as new:
        for c in (old, new):
            c.execute("set default_transaction_read_only = on")
        spec = load_spec(old, a.run_id)
        obj = spec["objective"]
        out: dict[str, Any] = {"features": compare_features(old, new, obj["searchFrom"], obj["searchTo"]),
                               "labels": compare_labels(old, new, old_run, new_run)}
        f, lab = out["features"], out["labels"]
        f["verdict"] = verdict("feature values", f["values"], f["beyond"], f["by_cause"], t["discoveryChangedFeatureShare"])
        lab["verdict"] = verdict("labels", lab["labels"], lab["differ"], lab["by_cause"], t["discoveryChangedLabelShare"])
        passed = f["verdict"]["passed"] and lab["verdict"]["passed"] and not f["ranks_wrong"]
        exact = f["different"] == 0 and f["only_old"] == f["only_new"] == 0 and lab["exact"]
        lines = [f["verdict"]["line"], lab["verdict"]["line"]]
        if not f["same_list"]:
            lines.append(f"Another member list: {f['only_old']} member-days only before, {f['only_new']} only after; of the shared ones "
                         f"{f['own_beyond']} own values differ. Ranks worked out again: {f['ranks_wrong']} of {f['ranks_checked']} are not what the day's members give.")
        if a.search:
            # Both sides at once: the pair before and after the change.
            with ProcessPoolExecutor(2, mp_context=get_context("spawn")) as pool:
                before, after = pool.map(search, (a.old, a.new), (old_run, new_run), (spec, spec))
            on_old = load_dataset(old, old_run, obj["searchFrom"], obj["searchTo"])
            masks = [[rule_mask(on_old, atoms) for atoms in side["holdUp"]] for side in (before, after)]
            same = rules_match(*masks)
            now = after["holdUp"]
            out["search"] = {"rulesHoldUp": len(now), "rulesHeldUpBefore": len(before["holdUp"]), "sameRules": same,
                             "trials": len(after["rows"]), "trialsBefore": len(before["rows"]),
                             "trialsSame": trials_same(after["rows"], before["rows"]),
                             "fingerprint": after["fingerprint"], "fingerprintBefore": before["fingerprint"]}
            passed = passed and same
            exact = exact and out["search"]["fingerprint"] == out["search"]["fingerprintBefore"]
            lines.append(f"{len(now)} rules hold up; the same rules: {'yes' if same else 'NO'}. Fingerprint {out['search']['fingerprint']}, "
                         f"{out['search']['trialsSame']} of {len(before['rows'])} trials equal (reported, not gated).")
        out["passed"], out["exact"] = passed, exact
        lines.append(f"{'PASSES' if passed else 'STOPS'}; exact: {'yes' if exact else 'no'}.")
    if a.out:
        with open(a.out, "w") as h:
            json.dump(out, h, indent=1)
    print("\n".join(lines))
    return 0 if passed else 3


if __name__ == "__main__":
    raise SystemExit(main())
