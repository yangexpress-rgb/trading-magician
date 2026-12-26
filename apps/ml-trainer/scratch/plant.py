"""Planted-effect test of the stability gate (Yong, 2026-12-25): a made-up edge of known size put on
one rule of the search's own rule space, in memory only. Nothing is written to a store.

An edge is an extra win rate: some of the rule's losing or flat events, drawn at random, become wins
with the return of one of the rule's own real wins. So every planted outcome is one the label could
have given. The rest of the data stays as it is."""
from __future__ import annotations

import dataclasses
import itertools

import numpy as np

# Expected out-of-sample t of the four sizes: one the bars should refuse, one near them, two above.
TARGETS = (1.5, 2.5, 4.0, 6.0)


def whole_mask(engine, ds, atoms):
    """The rule's events at the whole period's cut-offs; atoms are (column, side, quantile)."""
    m = np.ones(len(ds.day), bool)
    for column, side, q in atoms:
        c = ds.columns.index(column)
        m &= engine.atom_mask(ds.X, engine.Atom(c, side, q), float(engine.thresholds(ds.X[:, c], (q,))[0]))
    return m


def plant(engine, ds, atoms, extra_win, seed):
    """A copy of ds whose rule wins extra_win more often (0.02 = 2 points), and what was changed."""
    rule = whole_mask(engine, ds, atoms)
    lose, wins = np.flatnonzero(rule & ~ds.win), np.flatnonzero(rule & ds.win)
    if len(wins) == 0:
        raise ValueError("the rule has no real win to take a return from")
    rng = np.random.default_rng(seed)
    n = min(len(lose), int(round(extra_win * rule.sum())))
    flip = np.sort(rng.choice(lose, n, replace=False))
    ret, win = ds.ret.copy(), ds.win.copy()
    ret[flip] = ds.ret[rng.choice(wins, n, replace=True)]
    win[flip] = True
    init = {f.name: getattr(ds, f.name) for f in dataclasses.fields(ds) if f.init}
    out = type(ds)(**{**init, "ret": ret, "win": win})
    return out, {
        "events": int(rule.sum()),
        "flipped": n,
        "winBefore": float(ds.win[rule].mean()),
        "winAfter": float(win[rule].mean()),
        "returnBefore": float(ds.ret[rule].mean()),
        "returnAfter": float(ret[rule].mean()),
        "excessBefore": float(ds.excess[rule].mean()),
        "excessAfter": float(out.excess[rule].mean()),
    }


def oos_mask(engine, ds, atom):
    """One condition over the test years, each at its own training years' cut-off."""
    column, side, q = atom
    c = ds.columns.index(column)
    m = np.zeros(len(ds.day), bool)
    for y in engine.TEST_YEARS:
        train, test = engine.fold_rows(ds, y)
        if test.any() and train.any():
            level = float(engine.thresholds(ds.X[train, c], (q,))[0])
            m |= test & engine.atom_mask(ds.X, engine.Atom(c, side, q), level)
    return m


def out_of_sample(engine, ds, atoms, masks=None):
    """The rule over every test year at that year's own training cut-offs, as the engine scores it."""
    rule = np.logical_and.reduce([oos_mask(engine, ds, a) for a in atoms] if masks is None else masks)
    parts, has_parts, positive = [], [], 0
    for y in engine.TEST_YEARS:
        train, test = engine.fold_rows(ds, y)
        if not test.any() or not train.any():
            continue
        s, has = engine.day_series(ds, rule & test, ds.excess, engine.period_days(ds, test))
        parts.append(s)
        has_parts.append(has)
        positive += bool(s.mean() > 0)
    events = int(rule.sum())
    st = engine.series_stats(
        np.concatenate(parts), np.concatenate(has_parts), events,
        float(ds.win[rule].mean()) if events else 0.0, ds.horizon - 1, ds.horizon,
    )
    return {**st.as_dict(), "yearsPositive": positive}


def choose_rule(engine, ds, features, taken, min_events=5_000, max_events=40_000):
    """The two-condition rule to plant on, chosen before any planted run: its features are ones the
    screen passes in most folds (features), it is not among the tested rules (taken: frozensets of
    atoms), it signals on at least half the sessions, it wins at least as often as all rows together
    (else a planted edge is many times the rule's own win rate, made of a few real wins copied over
    and over), and its own edge is the closest to zero."""
    usual = float(ds.win.mean())
    grid = [(f, "le", q) for f in features for q in engine.LOW_QUANTILES]
    grid += [(f, "ge", q) for f in features for q in engine.HIGH_QUANTILES]
    whole = {a: whole_mask(engine, ds, (a,)) for a in grid}
    later = {a: oos_mask(engine, ds, a) for a in grid}
    best = None
    for a, b in itertools.combinations(grid, 2):
        if a[0] == b[0] or frozenset((a, b)) in taken:
            continue
        both = whole[a] & whole[b]
        n = int(both.sum())
        if not min_events <= n <= max_events or ds.win[both].mean() < usual:
            continue
        s = out_of_sample(engine, ds, (a, b), [later[a], later[b]])
        if s["days"] < s["sessions"] / 2:
            continue
        if best is None or abs(s["t"]) < abs(best[1]["t"]):
            best = ((a, b), s)
    if best is None:
        raise ValueError("no rule fits")
    return best


def size_for(engine, ds, atoms, target_t, seeds=range(100, 110), top=0.3):
    """The extra win rate whose mean out-of-sample t over ten draws is target_t (to 0.1 points)."""
    masks = [oos_mask(engine, ds, a) for a in atoms]

    def mean_t(x):
        draws = (plant(engine, ds, atoms, x, s)[0] for s in seeds)
        return float(np.mean([out_of_sample(engine, d, atoms, masks)["t"] for d in draws]))

    lo, hi = 0.0, top
    if mean_t(hi) < target_t:
        raise ValueError(f"t {target_t} is out of reach at {top:.0%}")
    while hi - lo > 0.001:
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if mean_t(mid) < target_t else (lo, mid)
    return round(hi, 3)


def shuffled(engine, ds, seed):
    """A copy with every real effect destroyed: the engine's own shuffle in blocks of dates."""
    index = np.arange(len(ds.day))
    probe = dataclasses.replace(ds)
    probe.excess, probe.win = index.astype(np.float64), ds.win
    source, _, ok = engine.block_shuffle(probe, seed)
    src = source[ok].astype(np.int64)
    pick = lambda v: None if v is None else v[ok]  # noqa: E731
    init = {f.name: getattr(ds, f.name) for f in dataclasses.fields(ds) if f.init}
    # The exit keeps its distance from the entry, so the purge still works.
    hold = (ds.exit_day - ds.day)[src]
    init.update(
        X=ds.X[ok], day=ds.day[ok], inst=ds.inst[ok], left_index=pick(ds.left_index),
        ret=ds.ret[src], win=ds.win[src],
        exit_day=np.minimum(ds.day[ok] + hold, len(ds.days) - 1).astype(ds.exit_day.dtype),
    )
    return type(ds)(**init)


def fate(engine, ds, atoms, tested, shown=20):
    """What one run made of the planted rule. tested: every candidate with a verdict, from
    noise.collect(). A relative is another rule with at least half its events inside the planted
    rule's, or holding at least half of them."""
    want = frozenset(atoms)
    order = sorted(tested, key=lambda c: -c["t"])
    rule = whole_mask(engine, ds, atoms)
    place = next((i + 1 for i, c in enumerate(order) if frozenset(map(tuple, c["atoms"])) == want), None)
    others = []
    for i, c in enumerate(order):
        own = frozenset(map(tuple, c["atoms"]))
        if own == want:
            continue
        m = whole_mask(engine, ds, sorted(own))
        both = int((m & rule).sum())
        relative = both >= 0.5 * max(int(m.sum()), 1) or both >= 0.5 * int(rule.sum())
        others.append({"place": i + 1, "relative": relative, "verdict": c["verdict"], "rule": sorted(own)})
    hold = [o for o in others if o["verdict"] == "holds_up"]
    return {
        "tested": len(order),
        "place": place,
        "shown": place is not None and place <= shown,
        "verdict": order[place - 1]["verdict"] if place else None,
        "t": order[place - 1]["t"] if place else None,
        "bestRelative": next((o for o in others if o["relative"]), None),
        "relativesHoldUp": [o["rule"] for o in hold if o["relative"]],
        "unrelatedHoldUp": [o["rule"] for o in hold if not o["relative"]],
    }


def gate(normal, reruns, need):
    """Whether the planted rule passes with need of the reruns: found among the tested rules and
    holding up, in the normal run and in at least need reruns."""
    ok = lambda r: r["place"] is not None and r["verdict"] == "holds_up"  # noqa: E731
    return ok(normal) and sum(map(ok, reruns)) >= need
