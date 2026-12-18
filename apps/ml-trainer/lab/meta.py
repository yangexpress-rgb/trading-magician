"""Meta-labeling v1, §1-§2: the rule signals and their trades (docs/ml/ml_meta_label_spec_v1.md).

    python -m lab.meta signals --home <home> [--through YYYY-MM-DD]
    python -m lab.meta match --home <home> --app-trades <file.csv> [--through YYYY-MM-DD]

``signals`` reads the ml_v1 store and the lab store's daily bars and writes, under
``<home>/lab/ml/meta/``:

- ``signals.parquet``: one row per (rule, stock, day the rule's conditions hold), with ``first``
  (the first true day after a false one: the spec's signal, used for training) and the trade
  label of a buy at the next open: entry and exit day, prices, ``y_ret`` (net of 5 bp a side),
  ``y_win`` and ``label_end`` (= the exit day, for purge and embargo). Every true day is kept,
  because the app buys on any true day while the stock isn't held (reading 2, decision 2): the
  meta score is made for every true day so the app always has a score of its own;
- ``counts.json`` / ``counts.md``: signals, win rate and mean net return per rule and year, first
  true days, funded or not (§1).

``match`` checks the generator against the app's trades (§1 check): a CSV with columns
``rule, symbol, entry_day`` and optionally ``exit_day`` (one row per app trade). A trade is found
when the rule has a true day whose next session is ``entry_day``; with ``exit_day``, the label's
exit must also agree. Rows after the data limit are compared on days and symbols only.

Readings agreed with Yong on 2026-12-18 (Drive "checks before building"):

- pullback_v3b keeps S00402's own ranking filter: the top 20% of the day's S&P 500 rows by
  12-month return skipping the last month (``mom_ret_252_21``), count rounded down, ties by
  symbol (the app's ``selectionCount`` / ``rankUniverse``);
- trades buy at the open after the signal close; no bar at that open = no trade; a name with no
  bar on its exit open is sold at its last close (reading 14);
- capitulation rules sell at the open five sessions after entry; the pullback rules sell at the
  open after a close where close > SMA5, RSI2 > 70 or close < SMA200 (an exit that turns true:
  every exit condition is false on the signal day), or at the open ten sessions after entry;
- nothing from the holdout is read for results: bars stop at 2024-12-31 and a trade whose exit
  would fall later has no label (reading 13). Signal days after that can still be generated
  (``--through``) for the day-and-symbol match.
"""

from __future__ import annotations

import argparse
import csv
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from lab import model as m
from lab import model_v2 as v2

LIMIT_DAY = v2.LIMIT_DAY
APP_CAPITAL = 10000.0
APP_SIZE = 2000.0
APP_EXPOSURE = 10000.0
COUNT_YEARS = tuple(str(y) for y in range(2016, 2025))


@dataclass(frozen=True)
class Rule:
    id: str
    universe: str
    conditions: tuple[tuple[str, str, float], ...]  # (ml_v1 column, op, threshold)
    exit: str  # "fixed": sell at the open `bars` sessions after entry; "pullback": exit conditions or time stop
    bars: int
    top_pct: float | None = None  # keep only the day's top x% by `top_by` (descending)
    top_by: str | None = None
    rank_by: str = "mom_ret_21"  # the app's ranking: which signals get funded first (cap: 1-month return ascending)
    rank_desc: bool = False
    loss_limit: float = 1000.0  # the strategy's daily loss limit in $ (S00402: 400)


CAP_EXIT = "fixed"
RULES: dict[str, Rule] = {
    r.id: r
    for r in (
        Rule(
            "cap_strict",
            "sp500",
            (("rev_ret_1", "<=", -0.05), ("rev_ret_5_1", "<=", -0.03), ("mkt_spy_ret_20_1", "<=", -0.035),
             ("rev_ret_60_1", "<=", -0.14), ("mkt_spy_ret_1", "<", 0.0)),
            CAP_EXIT,
            5,
        ),
        Rule(
            "cap_ndx",
            "ndx",
            (("rev_ret_1", "<=", -0.05), ("rev_ret_5_1", "<=", -0.03), ("mkt_spy_ret_20_1", "<=", -0.035),
             ("mkt_spy_ret_1", "<", 0.0)),
            CAP_EXIT,
            5,
        ),
        Rule(
            "cap_loose",
            "sp500",
            (("rev_ret_1", "<=", -0.04), ("rev_ret_5_1", "<=", -0.02), ("mkt_spy_ret_20_1", "<=", -0.02)),
            CAP_EXIT,
            5,
        ),
        Rule(
            "pullback_v3b",
            "sp500",
            (("mkt_spy_ma_dist_200", ">=", 0.05), ("mom_ma_dist_200", ">=", 0.20), ("rev_rsi_2", "<", 10.0),
             ("rev_ma_dist_5", "<=", -0.03)),
            "pullback",
            10,
            top_pct=20.0,
            top_by="mom_ret_252_21",
            rank_by="mom_ret_252_21",
            rank_desc=True,
            loss_limit=400.0,
        ),
        Rule(
            "pullback_loose",
            "sp500",
            (("mkt_spy_ma_dist_200", ">=", 0.0), ("mom_ma_dist_200", ">=", 0.10), ("rev_rsi_2", "<", 10.0)),
            "pullback",
            10,
            rank_by="mom_ret_252_21",
            rank_desc=True,
        ),
    )
}
# Pullback exit (S00402): close > SMA5, RSI2 > 70 or close < SMA200, read from the store's columns.
EXIT_COLUMNS = ("rev_ma_dist_5", "rev_rsi_2", "mom_ma_dist_200")

# close vs SMA5 / SMA200 compared with a 1e-9 relative tolerance: VST's close on 2024-06-10 equals
# its SMA5 exactly, and float noise would otherwise call it above (the app holds on).
TIE = 1e-9

# (rule, symbol, signal day): false signals from bad vendor adjustments after 2020 spin-offs (RTX's
# adjusted close falls 71% on 2020-04-03, raw 42%; ARNC's 89% on 2020-04-01, raw 57%, which reaches cap_loose through the prior 5-day return
# on 2020-04-02; RTX's cap_loose signal on 2020-04-02 is real and stays). Left out of
# training and testing by default (Yong, 2026-12-18; --include-bad-adjustments keeps them). Stored
# prices are never changed; the report lists them by name.
BAD_ADJUSTMENTS: frozenset[tuple[str, str, str]] = frozenset(
    {("cap_strict", "RTX", "2020-04-03"), ("cap_loose", "RTX", "2020-04-03"), ("cap_loose", "ARNC", "2020-04-02")}
)

OPS = {
    "<": np.less,
    "<=": np.less_equal,
    ">": np.greater,
    ">=": np.greater_equal,
}


def meta_dir(home: Path) -> Path:
    return home / "lab" / "ml" / "meta"


# ---------------------------------------------------------------------------
# Panel: one universe's store rows, the columns the rules read


@dataclass
class Panel:
    universe: str
    calendar: np.ndarray  # every trading day with rows, datetime64[D]
    cix: np.ndarray  # per row: index into calendar
    instrument: np.ndarray  # per row: instrument id (str)
    symbol: np.ndarray
    cols: dict[str, np.ndarray]


def panel_columns() -> list[str]:
    names = {c for r in RULES.values() for c, _, _ in r.conditions}
    names |= {r.top_by for r in RULES.values() if r.top_by} | {r.rank_by for r in RULES.values()}
    names |= set(EXIT_COLUMNS)
    return sorted(names)


def load_panel(home: Path, universe: str, through: str | None) -> Panel:
    import pyarrow as pa
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    root = m.store_dir(home)
    want = panel_columns()
    parts = []
    for path in sorted(root.glob("year=*/data.parquet")):
        t = pq.read_table(path, columns=["date", "instrument_id", "symbol", "universe", *want])
        t = t.filter(pc.equal(t["universe"], universe))
        if through:
            t = t.filter(pc.less_equal(t["date"], pa.scalar(np.datetime64(through, "D").astype(object), t["date"].type)))
        parts.append(t)
    if not parts:
        raise SystemExit(f"No ml_v1 feature files under {root}")
    f = pa.concat_tables(parts, promote_options="default")
    dates = np.array(f["date"].to_pylist(), dtype="datetime64[D]")
    return panel_from(
        universe,
        dates,
        np.array(f["instrument_id"].to_pylist(), dtype=object),
        np.array(f["symbol"].to_pylist(), dtype=object),
        {c: f[c].to_numpy(zero_copy_only=False).astype(np.float64) for c in want},
    )


def panel_from(universe: str, dates: np.ndarray, instrument: np.ndarray, symbol: np.ndarray, cols: dict[str, np.ndarray]) -> Panel:
    """A panel sorted by (day, symbol)."""
    keep = dates >= np.datetime64(m.DATA_FROM)
    order = np.lexsort((symbol.astype(str), dates))
    order = order[keep[order]]
    d = dates[order]
    calendar, cix = np.unique(d, return_inverse=True)
    return Panel(universe, calendar, cix, instrument[order], symbol[order], {k: v[order] for k, v in cols.items()})


# ---------------------------------------------------------------------------
# Signals (§1)


def top_mask(panel: Panel, column: str, pct: float) -> np.ndarray:
    """The day's top pct% of rows by column (descending), count rounded down (at least 1), ties
    by symbol; rows without a value are never kept but count toward the day's size (the app
    counts every member)."""
    out = np.zeros(len(panel.cix), dtype=bool)
    x = panel.cols[column]
    bounds = np.flatnonzero(np.r_[True, panel.cix[1:] != panel.cix[:-1], True])
    for a, b in zip(bounds[:-1], bounds[1:]):
        n = max(1, int(np.floor((b - a) * pct / 100)))
        v = x[a:b]
        ok = np.flatnonzero(np.isfinite(v))
        # rows are sorted by symbol within the day, so a stable sort on -value breaks ties by symbol
        best = ok[np.argsort(-v[ok], kind="stable")][:n]
        out[a + best] = True
    return out


def condition_mask(panel: Panel, rule: Rule) -> np.ndarray:
    ok = np.ones(len(panel.cix), dtype=bool)
    for col, op, th in rule.conditions:
        v = panel.cols[col]
        with np.errstate(invalid="ignore"):
            ok &= np.isfinite(v) & OPS[op](v, th)
    if rule.top_pct is not None and rule.top_by:
        ok &= top_mask(panel, rule.top_by, rule.top_pct)
    return ok


def first_true(panel: Panel, true: np.ndarray) -> np.ndarray:
    """For true rows: whether the stock's previous session was not true (or had no row)."""
    key = {(str(i), int(c)) for i, c in zip(panel.instrument[true], panel.cix[true])}
    rows = np.flatnonzero(true)
    first = np.zeros(len(true), dtype=bool)
    for r in rows:
        first[r] = (str(panel.instrument[r]), int(panel.cix[r]) - 1) not in key
    return first


def exit_flags(panel: Panel) -> tuple[dict[str, int], np.ndarray]:
    """Instruments x calendar: whether the pullback exit holds at that close (False without a row)."""
    ids = sorted({str(i) for i in panel.instrument})
    index = {iid: k for k, iid in enumerate(ids)}
    with np.errstate(invalid="ignore"):
        hit = (
            (panel.cols["rev_ma_dist_5"] > TIE)
            | (panel.cols["rev_rsi_2"] > 70)
            | (panel.cols["mom_ma_dist_200"] < -TIE)
        )
    flags = np.zeros((len(ids), len(panel.calendar)), dtype=bool)
    rows = np.array([index[str(i)] for i in panel.instrument], dtype=int)
    flags[rows, panel.cix] = hit
    return index, flags


def trade(rule: Rule, bars: v2.Bars, i: int, s: int, flags_row: np.ndarray | None, limit: int, cost: float = m.COST_PER_SIDE) -> dict[str, Any] | None:
    """The trade of a signal at the close of calendar day s for bar row i: None when there is no
    next session or no bar at its open; exit None when it falls after ``limit``."""
    e = s + 1
    if e > limit or e >= bars.open.shape[1]:
        return None
    o = bars.open[i, e]
    if not np.isfinite(o) or o <= 0:
        return None
    x = e + rule.bars
    if rule.exit == "pullback" and flags_row is not None:
        hits = np.flatnonzero(flags_row[e : e + rule.bars])  # closes e .. e+bars-1
        if len(hits):
            x = e + int(hits[0]) + 1
    out: dict[str, Any] = {"entry_ix": e, "entry_px": float(o), "exit_ix": None, "exit_px": None, "y_ret": None}
    if x > limit:
        return out
    px = v2.sell_price(bars, i, x)
    if not np.isfinite(px):
        return out
    out.update(exit_ix=x, exit_px=px, y_ret=px * (1 - cost) / (o * (1 + cost)) - 1)
    return out


def generate(panel: Panel, rule: Rule, bars: v2.Bars | None, excluded: frozenset[tuple[str, str, str]] = frozenset()) -> dict[str, np.ndarray]:
    """Every true day of the rule, with its first-day flag and trade label (when bars are given)."""
    true = condition_mask(panel, rule)
    first = first_true(panel, true)
    if excluded:
        for r in np.flatnonzero(true):
            if (rule.id, str(panel.symbol[r]), str(panel.calendar[panel.cix[r]])) in excluded:
                true[r] = False
    rows = np.flatnonzero(true)
    n = len(rows)
    out: dict[str, Any] = {
        "rule": np.array([rule.id] * n, dtype=object),
        "day": panel.calendar[panel.cix[rows]],
        "instrument_id": panel.instrument[rows],
        "symbol": panel.symbol[rows],
        "first": first[rows],
        "rank_value": panel.cols[rule.rank_by][rows],
        "row": rows,
        "entry_day": np.full(n, np.datetime64("NaT", "D"), dtype="datetime64[D]"),
        "exit_day": np.full(n, np.datetime64("NaT", "D"), dtype="datetime64[D]"),
        "entry_px": np.full(n, np.nan),
        "exit_px": np.full(n, np.nan),
        "y_ret": np.full(n, np.nan),
    }
    if bars is not None:
        limit = int(np.searchsorted(bars.calendar, np.datetime64(LIMIT_DAY), side="right")) - 1
        index, flags = exit_flags(panel) if rule.exit == "pullback" else ({}, None)
        cpos = np.searchsorted(bars.calendar, out["day"])
        for k, r in enumerate(rows):
            i = bars.index.get(str(panel.instrument[r]))
            if i is None:
                continue
            frow = None
            if flags is not None:
                # the panel's calendar is the bars' calendar (both are the store's trading days)
                frow = flags[index[str(panel.instrument[r])]]
            t = trade(rule, bars, i, int(cpos[k]), frow, limit)
            if t is None:
                continue
            out["entry_day"][k] = bars.calendar[t["entry_ix"]]
            out["entry_px"][k] = t["entry_px"]
            if t["exit_ix"] is not None:
                out["exit_day"][k] = bars.calendar[t["exit_ix"]]
                out["exit_px"][k] = t["exit_px"]
                out["y_ret"][k] = t["y_ret"]
    out["y_win"] = np.where(np.isfinite(out["y_ret"]), (out["y_ret"] > 0).astype(float), np.nan)
    out["label_end"] = out["exit_day"]
    return out


def counts(sig: dict[str, np.ndarray]) -> dict[str, Any]:
    """§1: first true days per rule and year, with win rate and mean net return of the labelled ones."""
    out: dict[str, Any] = {}
    years = sig["day"].astype("datetime64[Y]").astype(int) + 1970 if len(sig.get("day", [])) else np.array([])
    for rule in RULES:
        sel = (sig["rule"] == rule) & sig["first"]
        row: dict[str, Any] = {}
        for y in [*COUNT_YEARS, "total", "2022-2024"]:
            if y == "total":
                ys = sel & (years >= 2016) & (years <= 2024)
            elif y == "2022-2024":
                ys = sel & (years >= 2022) & (years <= 2024)
            else:
                ys = sel & (years == int(y))
            r = sig["y_ret"][ys]
            r = r[np.isfinite(r)]
            row[y] = {
                "signals": int(ys.sum()),
                "signal_days": len(np.unique(sig["day"][ys])),
                "labelled": len(r),
                "win_rate": float((r > 0).mean()) if len(r) else None,
                "mean_net": float(r.mean()) if len(r) else None,
            }
        out[rule] = row
    return out


def counts_markdown(c: dict[str, Any]) -> str:
    pct = lambda x: "–" if x is None else f"{x * 100:.2f}%"
    head = ["Rule", *COUNT_YEARS, "Total"]
    lines = ["# Meta-labeling v1: signals per rule and year (first true days, funded or not)", "",
             "| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    for rule, row in c.items():
        lines.append("| " + " | ".join([rule, *(f"{row[y]['signals']:,}" for y in [*COUNT_YEARS, "total"])]) + " |")
    lines += ["", "| Rule | Win rate, all | Mean net, all | Win rate, 2022–24 | Mean net, 2022–24 | Signal days, 2022–24 |",
              "|---|---|---|---|---|---|"]
    for rule, row in c.items():
        a, b = row["total"], row["2022-2024"]
        lines.append(f"| {rule} | {pct(a['win_rate'])} | {pct(a['mean_net'])} | {pct(b['win_rate'])} | {pct(b['mean_net'])} | {b['signal_days']} |")
    lines += ["", "Net of 5 bp a side; trades whose exit falls after 2024-12-31 have no label."]
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# App-mode account (step 2): one strategy's $10,000 account as the app's back tester runs it


def app_account(
    rule: Rule,
    sig: dict[str, np.ndarray],
    bars: v2.Bars,
    flags: tuple[dict[str, int], np.ndarray] | None,
    c_from: int,
    c_to: int,
    *,
    capital: float = APP_CAPITAL,
    size: float = APP_SIZE,
    exposure_cap: float = APP_EXPOSURE,
    loss_limit: float | None = None,
    cost: float = m.COST_PER_SIDE,
    sizes: np.ndarray | None = None,
) -> dict[str, Any]:
    """The account over calendar days c_from..c_to, each day in the app's order (``sizes``: a
    dollar size per signal row in place of $2,000, for meta-labeling's two-tier sizing, §5):

    1. sell positions marked for exit at the open (a name without a bar: its last close);
    2. fill the buys accepted at the previous close, in rank order, at open × (1 + 5 bp): the room
       is min($10,000, cash + gross) − gross, gross = held shares at the day's close including buys
       already filled that day (the app sizes fills at the fill, fitAtFill); shares =
       floor(min($2,000, room) / price), none = not funded;
    3. equity at the close; a fall from the previous close of at least the daily loss limit halts
       new entries decided at this close;
    4. mark exits: the time stop (sell at the open ``bars`` sessions after entry) or, for the
       pullback rules, the exit conditions at this close;
    5. unless halted or on the last day: every true day's signal with a bar that isn't held, in
       the strategy's ranking order (ties by symbol), shares = floor($2,000 / close), accepted
       while shares × close fits both $10,000 − exposure and equity − exposure (exposure: held
       positions not marked for exit plus buys accepted so far, at this close). A signal not
       accepted can be bought on a later true day.
    """
    limit = loss_limit if loss_limit is not None else rule.loss_limit
    days: dict[int, list[tuple[float, str, int]]] = {}
    cpos = np.searchsorted(bars.calendar, sig["day"])
    for k in range(len(sig["day"])):
        c = int(cpos[k])
        if c < c_from or c > c_to:
            continue
        i = bars.index.get(str(sig["instrument_id"][k]))
        if i is None or not np.isfinite(bars.close[i, c]):
            continue
        v = float(sig["rank_value"][k])
        key = (-v if rule.rank_desc else v) if np.isfinite(v) else np.inf
        days.setdefault(c, []).append((key, str(sig["symbol"][k]), i, float(sizes[k]) if sizes is not None else size))
    symbol_of = {i: s for c in days for _, s, i, _ in days[c]}
    want: dict[int, float] = {}
    instrument_of = {i: iid for iid, i in bars.index.items()}
    cash = capital
    held: dict[int, dict[str, Any]] = {}
    pending: list[int] = []
    prev = capital
    nav: list[float] = []
    trades: list[dict[str, Any]] = []
    halts: list[str] = []
    not_funded = 0
    value = lambda i, c: float(bars.last_close[i, c]) if np.isfinite(bars.last_close[i, c]) else 0.0
    for c in range(c_from, c_to + 1):
        for i in [i for i, p in held.items() if p["marked"]]:
            p = held.pop(i)
            px = v2.sell_price(bars, i, c)
            cash += p["shares"] * px * (1 - cost)
            trades.append({**p["trade"], "exit_day": str(bars.calendar[c]), "exit_px": px})
        for i in pending:
            o = bars.open[i, c]
            if not np.isfinite(o) or o <= 0:
                not_funded += 1
                continue
            e = float(o) * (1 + cost)
            gross = sum(p["shares"] * value(j, c) for j, p in held.items())
            room = min(exposure_cap, cash + gross) - gross
            q = int(np.floor(min(want.get(i, size), room) / e)) if room > 0 else 0
            if q <= 0:
                not_funded += 1
                continue
            cash -= q * e
            held[i] = {"shares": q, "entry": c, "marked": False,
                       "trade": {"symbol": symbol_of[i], "instrument": instrument_of[i], "entry_day": str(bars.calendar[c]), "entry_px": float(o), "shares": q}}
        pending = []
        equity = cash + sum(p["shares"] * value(i, c) for i, p in held.items())
        nav.append(equity)
        halted = prev - equity >= limit
        if halted:
            halts.append(str(bars.calendar[c]))
        prev = equity
        for i, p in held.items():
            if p["marked"]:
                continue
            due = c + 1 >= p["entry"] + rule.bars
            if not due and rule.exit == "pullback" and flags is not None:
                row = flags[0].get(p["trade"].get("instrument", ""), None)
                due = bool(row is not None and flags[1][row, c])
            p["marked"] = due
        if halted or c >= c_to:
            continue
        exposure = sum(p["shares"] * value(i, c) for i, p in held.items() if not p["marked"])
        for _, sym, i, sz in sorted(days.get(c, [])):
            if i in held or i in pending:
                continue
            close = float(bars.close[i, c])
            q = int(np.floor(sz / close))
            if q <= 0:
                continue
            need = q * close
            if need <= exposure_cap - exposure and need <= equity - exposure:
                pending.append(i)
                want[i] = sz
                exposure += need
    for i, p in held.items():
        trades.append({**p["trade"], "exit_day": None, "exit_px": None})
    for t in trades:
        t.pop("instrument", None)
        if t["exit_px"] is not None:
            t["return"] = t["exit_px"] * (1 - cost) / (t["entry_px"] * (1 + cost)) - 1
    stats = v2.nav_stats(bars.calendar, c_from, np.array(nav), capital)
    return {
        "rule": rule.id,
        "from": str(bars.calendar[c_from]),
        "to": str(bars.calendar[c_to]),
        "total_return": stats.get("total_return"),
        "max_drawdown": stats.get("max_drawdown"),
        "sharpe": stats.get("sharpe"),
        "trades": sorted(trades, key=lambda t: (t["entry_day"], t["symbol"])),
        "halts": halts,
        "not_funded_at_open": not_funded,
        "nav": nav,
    }


# ---------------------------------------------------------------------------
# Stages


@dataclass
class Built:
    rule: Rule
    panel: Panel
    bars: v2.Bars | None
    sig: dict[str, np.ndarray]


def build(home: Path, store_url: str | None, through: str | None, *, with_bars: bool = True, exclude: bool = False,
          rules: list[str] | None = None) -> list[Built]:
    """Every rule's true days (with trade labels when bars are read)."""
    out: list[Built] = []
    excluded = BAD_ADJUSTMENTS if exclude else frozenset()
    chosen = [RULES[r] for r in (rules or list(RULES))]
    for universe in sorted({r.universe for r in chosen}):
        panel = load_panel(home, universe, through)
        bars = v2.load_bars_for(store_url, sorted({str(i) for i in panel.instrument}), panel.calendar, LIMIT_DAY) if with_bars else None
        for rule in chosen:
            if rule.universe == universe:
                g = generate(panel, rule, bars, excluded)
                m.emit(stage="signals", rule=rule.id, true_days=len(g["row"]), first=int(g["first"].sum()))
                out.append(Built(rule, panel, bars, g))
    return out


def concat(parts: list[dict[str, np.ndarray]]) -> dict[str, np.ndarray]:
    return {k: np.concatenate([p[k] for p in parts]) for k in parts[0]} if parts else {}


def write_signals(path: Path, sig: dict[str, np.ndarray]) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    cols = {k: v for k, v in sig.items() if k != "row"}
    table = pa.table({k: (v.tolist() if v.dtype == object else v) for k, v in cols.items()})
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, path)


def stage_signals(home: Path, store_url: str | None, through: str | None, exclude: bool) -> dict[str, Any]:
    sig = concat([b.sig for b in build(home, store_url, through, exclude=exclude)])
    out = meta_dir(home)
    write_signals(out / "signals.parquet", sig)
    c = counts(sig)
    c["excluded"] = sorted("/".join(x) for x in BAD_ADJUSTMENTS) if exclude else []
    m.write_json(out / "counts.json", c)
    (out / "counts.md").write_text(counts_markdown({k: v for k, v in c.items() if k in RULES}))
    return {"rows": len(sig.get("row", [])), "counts": {r: c[r]["total"]["signals"] for r in RULES}}


def read_app_trades(path: Path) -> list[dict[str, str]]:
    with path.open(newline="") as f:
        rows = list(csv.DictReader(f))
    need = {"rule", "symbol", "entry_day"}
    if rows and not need <= set(rows[0]):
        raise SystemExit(f"{path} needs columns {', '.join(sorted(need))} (exit_day optional)")
    return rows


def match(sig: dict[str, np.ndarray], trades: list[dict[str, str]], calendar: np.ndarray) -> dict[str, Any]:
    """Each app trade against the generator's true days: found when the rule has a true day for
    the symbol whose next session is the entry day; with an exit day and a label, the exits must agree."""
    nxt = {str(calendar[k]): str(calendar[k + 1]) for k in range(len(calendar) - 1)}
    by_key: dict[tuple[str, str, str], int] = {}
    for k in range(len(sig.get("row", []))):
        entry = nxt.get(str(sig["day"][k]))
        if entry:
            by_key[(str(sig["rule"][k]), str(sig["symbol"][k]), entry)] = k
    out: dict[str, Any] = {}
    for t in trades:
        rule, year = t["rule"], t["entry_day"][:4]
        bucket = out.setdefault(rule, {}).setdefault(year, {"app": 0, "found": 0, "exit_same": 0, "exit_checked": 0, "missing": [], "exit_differs": []})
        bucket["app"] += 1
        k = by_key.get((rule, t["symbol"], t["entry_day"]))
        if k is None:
            bucket["missing"].append(f"{t['symbol']} {t['entry_day']}")
            continue
        bucket["found"] += 1
        exit_day = (t.get("exit_day") or "").strip()
        ours = sig["exit_day"][k]
        if exit_day and not np.isnat(ours):
            bucket["exit_checked"] += 1
            if str(ours) == exit_day:
                bucket["exit_same"] += 1
            else:
                bucket["exit_differs"].append(f"{t['symbol']} {t['entry_day']}: app {exit_day}, ours {ours}")
    return out


def stage_match(home: Path, store_url: str | None, through: str | None, app_trades: Path, exclude: bool) -> dict[str, Any]:
    built = build(home, store_url, through, exclude=exclude)
    calendar = np.unique(np.concatenate([b.panel.calendar for b in built]))
    result = match(concat([b.sig for b in built]), read_app_trades(app_trades), calendar)
    m.write_json(meta_dir(home) / "match.json", result)
    return {r: {y: {k: v for k, v in b.items() if k in ("app", "found", "exit_checked", "exit_same")} for y, b in ys.items()} for r, ys in result.items()}


def stage_account(home: Path, store_url: str | None, rule_id: str, day_from: str, day_to: str, loss_limit: float | None, exclude: bool) -> dict[str, Any]:
    if day_to > LIMIT_DAY:
        raise SystemExit(f"Accounts end by {LIMIT_DAY}: the holdout stays sealed")
    if rule_id not in RULES:
        raise SystemExit(f"Unknown rule {rule_id}; known: {', '.join(RULES)}")
    (b,) = build(home, store_url, LIMIT_DAY, exclude=exclude, rules=[rule_id])
    assert b.bars is not None
    cal = b.bars.calendar
    c0 = int(np.searchsorted(cal, np.datetime64(day_from)))
    c1 = int(np.searchsorted(cal, np.datetime64(day_to), side="right")) - 1
    flags = exit_flags(b.panel) if b.rule.exit == "pullback" else None
    r = app_account(b.rule, b.sig, b.bars, flags, c0, c1, loss_limit=loss_limit)
    m.write_json(meta_dir(home) / "accounts" / f"{rule_id}_{day_from}_{day_to}.json", {k: v for k, v in r.items() if k != "nav"})
    return {k: (len(v) if k == "trades" else v) for k, v in r.items() if k != "nav"}


# ---------------------------------------------------------------------------
# Pattern Lab's daily summary (UI spec v1 §2-§3, N791): regime numbers and today's rule signals


SUMMARY_RULES = ("cap_strict", "cap_ndx", "pullback_v3b")
SUMMARY_DAYS = 60
SUMMARY_SIGNALS = 10
SUMMARY_NEAR = 5
REGIME_COLUMNS = {
    "spyVsSma200": "mkt_spy_ma_dist_200",
    "spyRet20": "mkt_spy_ret_20_1",
    "spyRet1": "mkt_spy_ret_1",
    "vix": "mkt_vix",
    "vixVsMa20": "mkt_vix_vs_ma20",
    "breadth200": "mkt_breadth_200",
}
ROW_COLUMNS = ("rev_ret_1", "rev_ret_5_1", "rev_ret_60_1", "mom_ma_dist_200", "rev_rsi_2", "liq_rel_vol_20")


def load_recent(home: Path, universe: str, years: int = 2) -> tuple[Panel, np.ndarray]:
    """The universe's rows from the latest ``years`` Parquet years, with the summary's columns,
    and each row's sector."""
    import pyarrow as pa  # noqa: PLC0415
    import pyarrow.compute as pc  # noqa: PLC0415
    import pyarrow.parquet as pq  # noqa: PLC0415

    root = m.store_dir(home)
    paths = sorted(root.glob("year=*/data.parquet"))[-years:]
    if not paths:
        raise SystemExit(f"No ml_v1 feature files under {root}")
    want = sorted(set(panel_columns()) | set(REGIME_COLUMNS.values()) | set(ROW_COLUMNS))
    parts = []
    for path in paths:
        t = pq.read_table(path, columns=["date", "instrument_id", "symbol", "universe", "sector", *want])
        parts.append(t.filter(pc.equal(t["universe"], universe)))
    f = pa.concat_tables(parts, promote_options="default")
    dates = np.array(f["date"].to_pylist(), dtype="datetime64[D]")
    sector = np.array(f["sector"].to_pylist(), dtype=object)
    cols = {c: f[c].to_numpy(zero_copy_only=False).astype(np.float64) for c in want}
    cols["_order"] = np.arange(len(dates), dtype=np.float64)
    panel = panel_from(universe, dates, np.array(f["instrument_id"].to_pylist(), dtype=object),
                       np.array(f["symbol"].to_pylist(), dtype=object), cols)
    return panel, sector[panel.cols["_order"].astype(int)]


def finite(x: float) -> float | None:
    return float(x) if np.isfinite(x) else None


def regime_series(panel: Panel) -> dict[str, Any]:
    """The market columns on each of the last 60 sessions (they are the same on every row of a day)."""
    days = panel.calendar[-SUMMARY_DAYS:]
    first = {int(c): k for k, c in reversed(list(enumerate(panel.cix)))}
    out: dict[str, Any] = {"days": [str(d) for d in days]}
    for key, col in REGIME_COLUMNS.items():
        out[key] = [finite(panel.cols[col][first[int(c)]]) for c in range(len(panel.calendar) - len(days), len(panel.calendar))]
    return out


def rule_summary(panel: Panel, sector: np.ndarray, rule: Rule) -> dict[str, Any]:
    """The rule on the panel's latest day: every signal counted, the top 10 by the strategy's
    ranking and up to 5 near misses (one condition short) with the condition they missed."""
    last = len(panel.calendar) - 1
    rows = np.flatnonzero(panel.cix == last)
    checks: list[tuple[str, np.ndarray]] = []
    for col, op, th in rule.conditions:
        v = panel.cols[col][rows]
        with np.errstate(invalid="ignore"):
            checks.append((col, np.isfinite(v) & OPS[op](v, th)))
    if rule.top_pct is not None and rule.top_by:
        checks.append(("top_20pct", top_mask(panel, rule.top_by, rule.top_pct)[rows]))
    ok = np.array([c for _, c in checks])
    met = ok.sum(axis=0)
    of = len(checks)
    rank = panel.cols[rule.rank_by][rows]
    key = np.where(np.isfinite(rank), -rank if rule.rank_desc else rank, np.inf)
    order = np.lexsort((panel.symbol[rows].astype(str), key))

    def row(k: int) -> dict[str, Any]:
        r = rows[k]
        c = lambda name: finite(panel.cols[name][r])  # noqa: E731
        return {
            "symbol": str(panel.symbol[r]),
            "sector": sector[r] or None,
            "signal": bool(met[k] == of),
            "met": int(met[k]),
            "of": of,
            "missed": [name for name, hit in checks if not hit[k]],
            # The failed condition's own value, for "missed: SPY not down on the day (+3.29%)";
            # the top-20% filter shows the 12-month return it ranks by.
            "missedValues": {
                name: c(rule.top_by if name == "top_20pct" and rule.top_by else name) for name, hit in checks if not hit[k]
            },
            "ret1": c("rev_ret_1"),
            "ret5": c("rev_ret_5_1"),
            "ret60": c("rev_ret_60_1"),
            "maDist200": c("mom_ma_dist_200"),
            "rsi2": c("rev_rsi_2"),
            "relVolume": c("liq_rel_vol_20"),
            "rankValue": c(rule.rank_by),
        }

    signals = [k for k in order if met[k] == of]
    near = [k for k in order if met[k] == of - 1]
    return {
        "rule": rule.id,
        "signals": len(signals),
        "members": int(len(rows)),
        "rows": [row(k) for k in signals[:SUMMARY_SIGNALS]] + [row(k) for k in near[:SUMMARY_NEAR]],
    }


def today_summary(home: Path) -> dict[str, Any]:
    """The daily summary in the shape the app checks (``LabMlSummary``, packages/domain/src/lab/ml-summary.ts)."""
    panels = {u: load_recent(home, u) for u in sorted({RULES[r].universe for r in SUMMARY_RULES})}
    sp, _ = panels["sp500"]
    as_of = str(sp.calendar[-1])
    manifest = m.store_dir(home) / "manifest.json"
    carried = False
    if manifest.exists():
        import json  # noqa: PLC0415

        years = json.loads(manifest.read_text()).get("years", {})
        carried = as_of in (years.get(as_of[:4], {}).get("provisional") or [])
    rules = []
    for rid in SUMMARY_RULES:
        rule = RULES[rid]
        panel, sector = panels[rule.universe]
        if str(panel.calendar[-1]) != as_of:
            continue  # a universe behind the other has no summary for the day
        rules.append(rule_summary(panel, sector, rule))
    return {"version": 1, "asOf": as_of, "vixCarried": carried, "regime": regime_series(sp), "rules": rules}


def stage_summary(home: Path) -> dict[str, Any]:
    s = today_summary(home)
    m.write_json(meta_dir(home) / "summary.json", s)
    return {"asOf": s["asOf"], "signals": {r["rule"]: r["signals"] for r in s["rules"]}}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m lab.meta")
    ap.add_argument("stage", choices=["signals", "match", "account", "summary"])
    ap.add_argument("--home", required=True, help="the companion's home folder")
    ap.add_argument("--through", default=LIMIT_DAY, help="last signal day read from the store (default 2024-12-31)")
    ap.add_argument("--app-trades", help="match: CSV of the app's trades (rule, symbol, entry_day[, exit_day])")
    ap.add_argument("--rule", help="account: the rule (cap_strict, cap_ndx, pullback_v3b, ...)")
    ap.add_argument("--from", dest="day_from", help="account: first day (YYYY-MM-DD)")
    ap.add_argument("--to", dest="day_to", help="account: last day (YYYY-MM-DD, at most 2024-12-31)")
    ap.add_argument("--loss-limit", type=float, help="account: daily loss limit in $ (default the rule's: S00402 400, else 1,000)")
    ap.add_argument("--include-bad-adjustments", action="store_true", help="keep the RTX/ARNC 2020 spin-off signals (left out by default)")
    ap.add_argument("--store-url", default=os.environ.get("DATABASE_URL"), help="local store, for daily bars")
    a = ap.parse_args(argv)
    home = Path(a.home)
    started = time.time()
    if a.stage == "signals":
        result = stage_signals(home, a.store_url, a.through, not a.include_bad_adjustments)
    elif a.stage == "summary":
        result = stage_summary(home)
    elif a.stage == "match":
        if not a.app_trades:
            raise SystemExit("match needs --app-trades <file.csv>")
        result = stage_match(home, a.store_url, a.through, Path(a.app_trades), not a.include_bad_adjustments)
    else:
        if not (a.rule and a.day_from and a.day_to):
            raise SystemExit("account needs --rule, --from and --to")
        result = stage_account(home, a.store_url, a.rule, a.day_from, a.day_to, a.loss_limit, not a.include_bad_adjustments)
    m.emit(stage=a.stage, finished=True, seconds=round(time.time() - started, 1), summary=result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
