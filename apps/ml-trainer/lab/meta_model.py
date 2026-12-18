"""Meta-labeling v1, the model (docs/ml/ml_meta_label_spec_v1.md §3-§9).

The rules (lab/meta.py) find the signals; one pooled LightGBM model learns which signals make
money. Two series: ``win`` (binary on y_win, the pass bar's series) and ``ret`` (regression on
y_ret, reported beside it for sizing).

Stages (``python -m lab.meta_model <stage> --home <home> [--series win|ret]``):

- ``cv``: settings grid on folds 2019, 2020, 2021 by mean AUC, early stopping on the fold's loss;
  then the filter threshold p* (and p*_high for the two-tier size) per portfolio rule, by mean
  Sharpe of the rule's app-mode account in the folds. Frozen once: a new idea is a new series.
- ``walk``: monthly refits from 2019 (training from 2016), purge by label end, 10-day embargo;
  every true day of every rule scored by the model in force on its signal day.
- ``report``: §6 portfolio tables, §7 pass lines on 2022-2024 alone, calibration, importance.
  Markdown + JSON under <home>/lab/ml/meta/.

Nothing reads a price after 2024-12-31: the holdout stays sealed (§8: scored only for a rule
whose filter passes, in a later build).
"""

from __future__ import annotations

import argparse
import math
import os
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np

from lab import meta
from lab import model as m
from lab import model_v2 as v2

CODE_VERSION = "meta-model 1"
MODEL_RULES = ("cap_strict", "cap_ndx", "cap_loose", "pullback_v3b", "pullback_loose")
PORTFOLIO_RULES = ("cap_strict", "cap_ndx", "pullback_v3b")
# Series keys as the app will know them (reading 4: hyphens only).
APP_KEYS = {r: f"meta-v1-{r.replace('_', '-')}" for r in PORTFOLIO_RULES}
CV_YEARS = m.CV_YEARS
WALK_FROM = "2019-01-01"
TEST_YEARS = (2022, 2023, 2024)
REPORT_YEARS = (2019, 2020, 2021, 2022, 2023, 2024)
MIN_SIGNALS = 1500  # §3: labelled signals before the first refit
MIN_TREES = 50
MAX_TREES = 600
EARLY_STOP = 50
DOMINANT_SHARE = 0.60  # §3: a rule above 60% of rows ...
CAPPED_SHARE = 0.50  # ... is weighted down to 50%
BOOTSTRAP = 2000
SEED = 7

GRID = [
    {"num_leaves": nl, "min_data_in_leaf": md, "lambda_l2": l2}
    for nl in (7, 15)
    for md in (50, 150)
    for l2 in (1.0, 10.0)
]
FIXED_COMMON = {
    "learning_rate": 0.03,
    "feature_fraction": 0.7,
    "max_bin": 255,
    "seed": SEED,
    "deterministic": True,
    "force_row_wise": True,
    "verbose": -1,
}


@dataclass(frozen=True)
class MetaSeries:
    key: str
    objective: str  # "binary" (y_win) or "regression" (y_ret)
    metric: str
    thresholds: tuple[float, ...]  # the filter's candidate cut-offs on the score


SERIES = {
    "win": MetaSeries("win", "binary", "binary_logloss", tuple(round(x, 3) for x in np.arange(0.30, 0.701, 0.025))),
    "ret": MetaSeries("ret", "regression", "l2", tuple(round(x, 4) for x in np.arange(-0.02, 0.0201, 0.0025))),
}

# Every column a rule tests: each gets a margin feature (how far past its threshold), NaN for rules
# that don't test it (§3 signal features).
MARGIN_COLUMNS = tuple(sorted({c for r in MODEL_RULES for c, _, _ in meta.RULES[r].conditions}))


def out_dir(home: Path) -> Path:
    return meta.meta_dir(home)


def series_dir(home: Path, s: MetaSeries) -> Path:
    return out_dir(home) / "models" / s.key


# ---------------------------------------------------------------------------
# Rows: every true day of every rule, with features and labels


@dataclass
class Rows:
    sig: dict[str, np.ndarray]  # meta.generate's columns for every true day of every rule
    X: np.ndarray  # float32 rows x features
    features: list[str]
    categorical: list[int]
    calendar: np.ndarray  # trading days (datetime64[D])
    cix: np.ndarray  # signal day -> calendar index
    end_ix: np.ndarray  # label end (exit day) -> calendar index, -1 without a label
    built: dict[str, meta.Built] = field(default_factory=dict)  # rule -> its panel, bars, signals
    files: dict[str, str] = field(default_factory=dict)
    flags: dict[str, Any] = field(default_factory=dict)  # rule -> its pullback exit flags (built once)

    def exit_flags(self, rule: str) -> Any:
        b = self.built[rule]
        if b.rule.exit != "pullback":
            return None
        if rule not in self.flags:
            self.flags[rule] = meta.exit_flags(b.panel)
        return self.flags[rule]

    @property
    def y_win(self) -> np.ndarray:
        return self.sig["y_win"]

    @property
    def y_ret(self) -> np.ndarray:
        return self.sig["y_ret"]

    def target(self, s: MetaSeries) -> np.ndarray:
        return self.y_win if s.objective == "binary" else self.y_ret

    def rule_rows(self, rule: str) -> np.ndarray:
        return self.sig["rule"] == rule

    def labelled_first(self) -> np.ndarray:
        """Training and AUC rows: first true days with a label (reading 2)."""
        return self.sig["first"].astype(bool) & np.isfinite(self.y_ret)


def margin(v: np.ndarray, op: str, th: float) -> np.ndarray:
    """How far past the threshold, positive when the condition holds with room to spare."""
    return th - v if op in ("<", "<=") else v - th


def signal_features(b: meta.Built) -> dict[str, np.ndarray]:
    """§3's three signal features for one rule's rows: margins, crowding, sessions since the
    stock's previous signal (first true day) of the same rule."""
    sig, panel, rule = b.sig, b.panel, b.rule
    rows = sig["row"]
    n = len(rows)
    out = {f"sig_margin_{c}": np.full(n, np.nan) for c in MARGIN_COLUMNS}
    scaled = []
    for col, op, th in rule.conditions:
        mg = margin(panel.cols[col][rows], op, th)
        out[f"sig_margin_{col}"] = mg
        scaled.append(mg / abs(th) if th != 0 else mg)
    out["sig_min_margin"] = np.min(np.vstack(scaled), axis=0) if scaled else np.full(n, np.nan)
    cix = panel.cix[rows]
    _, inv, cnt = np.unique(cix, return_inverse=True, return_counts=True)
    out["sig_crowding"] = (cnt[inv] - 1).astype(float)
    since = np.full(n, np.nan)
    last: dict[str, int] = {}
    for k in np.argsort(cix, kind="stable"):
        iid = str(sig["instrument_id"][k])
        if iid in last:
            since[k] = float(cix[k] - last[iid])
        if sig["first"][k]:
            last[iid] = int(cix[k])
    out["sig_days_since_prev"] = since
    return out


def store_rows(home: Path, wanted: dict[str, set[tuple[str, str]]]) -> tuple[dict[tuple[str, str, str], int], dict[str, np.ndarray], list[str], dict[str, str]]:
    """The ml_v1 rows for (universe, day, instrument) keys: every feature column, sector as codes."""
    import pyarrow as pa  # noqa: PLC0415
    import pyarrow.compute as pc  # noqa: PLC0415
    import pyarrow.parquet as pq  # noqa: PLC0415

    root = m.store_dir(home)
    files: dict[str, str] = {}
    parts = []
    for path in sorted(root.glob("year=*/data.parquet")):
        files[str(path.relative_to(root))] = m.sha256(path)
        t = pq.read_table(path)
        t = t.filter(pc.is_in(t["universe"], pa.array(sorted(wanted))))
        days = [str(d) for d in t["date"].to_pylist()]
        keep = [
            k for k, (u, d, i) in enumerate(zip(t["universe"].to_pylist(), days, t["instrument_id"].to_pylist()))
            if (d, i) in wanted.get(u, ())
        ]
        if keep:
            parts.append(t.take(pa.array(keep, type=pa.int64())))
    if not parts:
        raise SystemExit(f"No ml_v1 rows for the signals under {root}")
    f = pa.concat_tables(parts, promote_options="default")
    names = [n for n in f.column_names if n not in m.IDS]
    cols = {n: f[n].to_numpy(zero_copy_only=False).astype(np.float64) for n in names}
    sectors = np.array([s or "" for s in f["sector"].to_pylist()], dtype=object)
    codes = sorted({s for s in sectors if s})
    cols["sector"] = np.array([codes.index(s) if s else np.nan for s in sectors], dtype=np.float64)
    index = {
        (u, str(d), i): k
        for k, (u, d, i) in enumerate(zip(f["universe"].to_pylist(), f["date"].to_pylist(), f["instrument_id"].to_pylist()))
    }
    return index, cols, ["sector", *names], files


def load_rows(home: Path, store_url: str | None) -> Rows:
    built = meta.build(home, store_url, meta.LIMIT_DAY, exclude=True, rules=list(MODEL_RULES))
    by_rule = {b.rule.id: b for b in built}
    parts = [by_rule[r].sig for r in MODEL_RULES]
    sig = meta.concat(parts)
    universe = np.concatenate([np.array([by_rule[r].rule.universe] * len(by_rule[r].sig["row"]), dtype=object) for r in MODEL_RULES])
    wanted: dict[str, set[tuple[str, str]]] = {}
    for u, d, i in zip(universe, sig["day"], sig["instrument_id"]):
        wanted.setdefault(str(u), set()).add((str(d), str(i)))
    index, cols, names, files = store_rows(home, wanted)
    sf = meta.concat([signal_features(by_rule[r]) for r in MODEL_RULES])
    features = ["rule_code", *names, *sorted(sf)]
    X = np.full((len(sig["day"]), len(features)), np.nan, dtype=np.float32)
    X[:, 0] = np.array([MODEL_RULES.index(r) for r in sig["rule"]], dtype=np.float32)
    at = np.array([index.get((str(u), str(d), str(i)), -1) for u, d, i in zip(universe, sig["day"], sig["instrument_id"])])
    hit = at >= 0
    for j, n in enumerate(names, start=1):
        X[hit, j] = cols[n][at[hit]]
    for j, n in enumerate(sorted(sf), start=1 + len(names)):
        X[:, j] = sf[n]
    bars = next(iter(by_rule.values())).bars
    assert bars is not None
    cal = bars.calendar
    cix = np.searchsorted(cal, sig["day"])
    end_ix = np.where(np.isnat(sig["label_end"]), -1, np.searchsorted(cal, sig["label_end"]))
    m.emit(stage="rows", rows=len(cix), labelled_first=int((sig["first"].astype(bool) & np.isfinite(sig["y_ret"])).sum()),
           missing_features=int((~hit).sum()), features=len(features))
    return Rows(sig, X, features, [0, 1], cal, cix, end_ix, by_rule, files)


# ---------------------------------------------------------------------------
# Training


def train_mask(rows: Rows, t: int) -> np.ndarray:
    """First true days usable by a model in force from calendar day t: label ended before t
    (purge) and signal day more than 10 sessions before t (embargo)."""
    return rows.labelled_first() & (rows.end_ix >= 0) & (rows.end_ix < t) & (rows.cix < t - m.EMBARGO_DAYS)


def rule_weights(rule: np.ndarray) -> np.ndarray:
    """§3: equal per signal; a rule with more than 60% of the rows is weighted to 50%, the others
    share the rest in proportion. Mean weight 1."""
    w = np.ones(len(rule))
    if not len(rule):
        return w
    names, inv, cnt = np.unique(rule, return_inverse=True, return_counts=True)
    share = cnt / cnt.sum()
    top = int(np.argmax(share))
    if share[top] > DOMINANT_SHARE and len(names) > 1:
        per = np.where(np.arange(len(names)) == top, CAPPED_SHARE / share[top], (1 - CAPPED_SHARE) / (1 - share[top]))
        w = per[inv]
    return w / w.mean()


def fit(lgb, rows: Rows, s: MetaSeries, mask: np.ndarray, params: dict[str, Any], trees: int, valid: np.ndarray | None = None):
    y = rows.target(s)
    common = {"categorical_feature": rows.categorical, "free_raw_data": True}
    train = lgb.Dataset(rows.X[mask], y[mask], weight=rule_weights(rows.sig["rule"][mask]), **common)
    kwargs: dict[str, Any] = {}
    if valid is not None:
        vset = lgb.Dataset(rows.X[valid], y[valid], weight=rule_weights(rows.sig["rule"][valid]), reference=train, **common)
        kwargs = {"valid_sets": [vset], "callbacks": [lgb.early_stopping(EARLY_STOP, verbose=False)]}
    p = {**FIXED_COMMON, **params, "objective": s.objective, "metric": s.metric}
    return lgb.train(p, train, num_boost_round=trees, **kwargs)


def year_span(cal: np.ndarray, year: int) -> tuple[int, int]:
    a = int(np.searchsorted(cal, np.datetime64(f"{year}-01-01")))
    b = int(np.searchsorted(cal, min(np.datetime64(f"{year}-12-31"), np.datetime64(meta.LIMIT_DAY)), side="right")) - 1
    return a, b


# ---------------------------------------------------------------------------
# Accounts (§5, §6): the rule's app-mode account, as is or filtered by the score


def account(rows: Rows, rule: str, c0: int, c1: int, keep: np.ndarray | None = None, sizes: np.ndarray | None = None) -> dict[str, Any]:
    b = rows.built[rule]
    sel = rows.rule_rows(rule)
    if keep is not None:
        sel &= keep
    sub = {k: v[sel] for k, v in rows.sig.items()}
    assert b.bars is not None
    return meta.app_account(b.rule, sub, b.bars, rows.exit_flags(rule), c0, c1, sizes=sizes[sel] if sizes is not None else None)


def chained(accounts: list[dict[str, Any]], start: float = meta.APP_CAPITAL) -> dict[str, Any]:
    """Fresh $10,000 each year (§6), chained day by day: total return, Sharpe and max drawdown
    over the years together."""
    rets = []
    for a in accounts:
        curve = np.r_[start, np.asarray(a["nav"], dtype=float)]
        rets.append(curve[1:] / curve[:-1] - 1)
    r = np.concatenate(rets) if rets else np.array([])
    if not len(r):
        return {"total_return": None, "sharpe": None, "max_drawdown": None}
    curve = np.r_[1.0, np.cumprod(1 + r)]
    sd = r.std()
    return {
        "total_return": float(curve[-1] - 1),
        "sharpe": float(r.mean() / sd * np.sqrt(252)) if sd > 0 else None,
        "max_drawdown": float((1 - curve / np.maximum.accumulate(curve)).max()),
    }


def keep_at(score: np.ndarray, th: float) -> np.ndarray:
    return np.isfinite(score) & (score >= th)


def tier_sizes(score: np.ndarray, low: float, high: float) -> np.ndarray:
    return np.where(score >= high, meta.APP_SIZE, np.where(score >= low, meta.APP_SIZE / 2, 0.0))


MIN_OWN_DAYS = 30  # a rule's own cut-off needs at least this many distinct signal days in the folds
MIN_KEEP_SHARE = 0.40  # a candidate cut-off must keep this share of the trades over the fold years (Yong, 2026-12-18)


def best_of(grid: list[dict[str, Any]]) -> dict[str, Any] | None:
    ok = [g for g in grid if g["mean_sharpe"] is not None and g.get("meets_keep_floor", True)]
    return max(ok, key=lambda g: (g["mean_sharpe"], -g["threshold"])) if ok else None


def signal_days(rows: Rows, rule: str, years: tuple[int, ...]) -> int:
    """Distinct days with a first true day of the rule in the fold years."""
    yrs = rows.sig["day"].astype("datetime64[Y]").astype(int) + 1970
    sel = rows.rule_rows(rule) & rows.sig["first"].astype(bool) & np.isin(yrs, years)
    return int(len(np.unique(rows.sig["day"][sel])))


def choose_thresholds(rows: Rows, s: MetaSeries, score: np.ndarray, years: tuple[int, ...]) -> dict[str, Any]:
    """§5 and reading 9 (Yong, 2026-12-18): per portfolio rule, the cut-off with the best mean
    Sharpe of the filtered account over the fold years (ties: the lower cut-off), then p*_high
    above it for the two-tier size, but only for a rule whose fold years hold at least 30 distinct
    signal days. Any other rule uses the cut-offs chosen on all five rules pooled: the same cut-off
    on every rule's app-mode account, by the mean Sharpe over rules and fold years (each rule and
    year counts once, so pullback_loose's many signals don't outweigh the others)."""
    spans = {y: year_span(rows.calendar, y) for y in years}
    sharpe: dict[tuple[str, int, float, float | None], float | None] = {}
    trades: dict[tuple[str, int, float, float | None], int] = {}

    def year_sharpe(rule: str, y: int, low: float | None, high: float | None = None) -> float | None:
        """A year the cut-off leaves without trades counts as Sharpe 0 (cash), so a strict
        cut-off can't win by trading in fewer years (Yong, 2026-12-18)."""
        key = (rule, y, -math.inf if low is None else low, high)
        if key not in sharpe:
            keep = None if low is None else keep_at(score, low)
            sizes = tier_sizes(score, low, high) if (low is not None and high is not None) else None
            a = account(rows, rule, *spans[y], keep=keep, sizes=sizes)
            v = a["sharpe"]
            trades[key] = len(a["trades"])
            sharpe[key] = 0.0 if trades[key] == 0 else (v if v is not None and math.isfinite(v) else None)
        return sharpe[key]

    def year_trades(rule: str, low: float | None, high: float | None = None) -> dict[str, int]:
        out = {}
        for y in years:
            year_sharpe(rule, y, low, high)
            out[str(y)] = trades[(rule, y, -math.inf if low is None else low, high)]
        return out

    def mean_sharpe(rules: tuple[str, ...], low: float | None, high: float | None = None) -> float | None:
        vals = [v for r in rules for y in years if (v := year_sharpe(r, y, low, high)) is not None]
        return float(np.mean(vals)) if vals else None

    def total_trades(rules: tuple[str, ...], low: float | None) -> int:
        return sum(sum(year_trades(r, low).values()) for r in rules)

    def keep_share(rules: tuple[str, ...], low: float | None) -> float | None:
        base = total_trades(rules, None)
        return total_trades(rules, low) / base if base else None

    def pick(rules: tuple[str, ...]) -> dict[str, Any]:
        """The trade-keep floor (Yong, 2026-12-18): a cut-off that keeps under 40% of the
        rules' trades over the fold years (pooled over the rules) can't be chosen, so the
        cash years can't make a near-empty filter win. If no cut-off keeps 40%, the lowest
        one is used and marked."""
        grid = []
        for th in s.thresholds:
            share = keep_share(rules, th)
            grid.append({"threshold": th, "mean_sharpe": mean_sharpe(rules, th), "keep_share": share,
                         "meets_keep_floor": share is not None and share >= MIN_KEEP_SHARE})
        best = best_of(grid)
        p = best["threshold"] if best else min(s.thresholds)
        high_grid = [{"threshold": th, "mean_sharpe": mean_sharpe(rules, p, th)} for th in s.thresholds if th > p]
        hbest = best_of(high_grid)
        return {"p_star": p, "p_star_high": hbest["threshold"] if hbest else None, "keep_share": keep_share(rules, p),
                "keep_floor_met": best is not None, "grid": grid, "high_grid": high_grid}

    pooled = pick(MODEL_RULES)
    out: dict[str, Any] = {"pooled": {**pooled, "rules": list(MODEL_RULES)}}
    for rule in PORTFOLIO_RULES:
        days = signal_days(rows, rule, years)
        own = pick((rule,))
        use_own = days >= MIN_OWN_DAYS
        chosen = own if use_own else pooled
        out[rule] = {
            "p_star": chosen["p_star"],
            "p_star_high": chosen["p_star_high"],
            "keep_share": keep_share((rule,), chosen["p_star"]),
            "keep_floor_met": chosen["keep_floor_met"],
            "cutoff_from": "own" if use_own else "pooled",
            "signal_days_cv": days,
            "own": {k: own[k] for k in ("p_star", "p_star_high")},
            "as_is_mean_sharpe": mean_sharpe((rule,), None),
            "chosen_mean_sharpe": mean_sharpe((rule,), chosen["p_star"]),
            "trades_as_is": year_trades(rule, None),
            "trades_at_cutoff": year_trades(rule, chosen["p_star"]),
            "grid": own["grid"],
            "high_grid": own["high_grid"],
        }
        m.emit(stage="cv", rule=rule, signal_days=days, cutoff_from=out[rule]["cutoff_from"], p_star=chosen["p_star"],
               p_star_high=chosen["p_star_high"])
    return out


# ---------------------------------------------------------------------------
# Stages


def fold_tree_count(best_iteration: int) -> int:
    """Trees a CV fold scores with: early stopping's best, floored like the refits."""
    return max(int(best_iteration), MIN_TREES)


def stage_cv(home: Path, store_url: str | None, s: MetaSeries) -> dict[str, Any]:
    path = series_dir(home, s) / "settings.json"
    if path.exists():
        raise SystemExit("Settings are already frozen; a new idea is a new series (spec §4)")
    lgb = m.lightgbm()
    rows = load_rows(home, store_url)
    threads = os.cpu_count() or 4
    y = rows.target(s)
    started = time.time()
    results = []
    fold_scores: list[np.ndarray] = []
    for gi, point in enumerate(GRID):
        folds = []
        score = np.full(len(rows.cix), np.nan)
        for year in CV_YEARS:
            a, b = year_span(rows.calendar, year)
            train = train_mask(rows, a)
            valid = rows.labelled_first() & (rows.cix >= a) & (rows.cix <= b)
            model = fit(lgb, rows, s, train, {**point, "num_threads": threads}, MAX_TREES, valid)
            best = int(model.best_iteration or MAX_TREES)
            # Same floor as the refits (Yong, 2026-12-18): the fold scores the cut-offs are tuned on
            # come from at least MIN_TREES trees, so their scale carries over to the walk-forward.
            used = fold_tree_count(best)
            if model.num_trees() < used:
                model = fit(lgb, rows, s, train, {**point, "num_threads": threads}, used)
            in_year = (rows.cix >= a) & (rows.cix <= b)
            score[in_year] = model.predict(rows.X[in_year], num_iteration=used)
            fold = {"year": year, "best_iteration": best, "trees_used": used, "train_rows": int(train.sum()),
                    "valid_rows": int(valid.sum()), "auc": m.auc(score[valid], rows.y_win[valid])}
            folds.append(fold)
            m.emit(stage="cv", series=s.key, point=gi + 1, of=len(GRID), year=year, best=best, auc=fold["auc"])
        vals = [f["auc"] for f in folds if f["auc"] is not None and math.isfinite(f["auc"])]
        results.append({**point, "folds": folds, "mean_auc": float(np.mean(vals)) if vals else None})
        fold_scores.append(score)
    gi = max(range(len(results)), key=lambda k: -math.inf if results[k]["mean_auc"] is None else results[k]["mean_auc"])
    chosen = results[gi]
    cv_trees = int(np.median([f["best_iteration"] for f in chosen["folds"]]))
    thresholds = choose_thresholds(rows, s, fold_scores[gi], CV_YEARS)
    settings = {
        "series": s.key,
        "objective": s.objective,
        "params": {**FIXED_COMMON, **{k: chosen[k] for k in GRID[0]}, "num_threads": threads},
        "trees": max(cv_trees, MIN_TREES),
        "cv_trees": cv_trees,
        # Early stopping's own count per fold; the folds scored with at least MIN_TREES (trees_used).
        "fold_trees": {str(f["year"]): f["best_iteration"] for f in chosen["folds"]},
        "fold_trees_used": {str(f["year"]): f["trees_used"] for f in chosen["folds"]},
        "grid": results,
        "chosen_by": f"mean validation AUC (of y_win) over folds {', '.join(map(str, CV_YEARS))}; early stopping on {s.metric}",
        "thresholds": thresholds,
        "frozen_at": datetime.now(timezone.utc).isoformat(),
        "files": rows.files,
        "code_version": CODE_VERSION,
        "libraries": m.libraries(lgb),
        "cv_seconds": round(time.time() - started, 1),
    }
    m.write_json(path, settings)
    return {"series": s.key, "chosen": {k: chosen[k] for k in GRID[0]}, "mean_auc": chosen["mean_auc"], "trees": settings["trees"],
            "p_star": {r: t["p_star"] for r, t in thresholds.items() if r != "pooled"},
            "cutoff_from": {r: (t["cutoff_from"], t["signal_days_cv"]) for r, t in thresholds.items() if r != "pooled"}}


def month_starts(cal: np.ndarray, start: str, end: str) -> list[int]:
    sel = np.flatnonzero((cal >= np.datetime64(start)) & (cal <= np.datetime64(end)))
    months = cal[sel].astype("datetime64[M]")
    return [int(sel[k]) for k in range(len(sel)) if k == 0 or months[k] != months[k - 1]]


def stage_walk(home: Path, store_url: str | None, s: MetaSeries) -> dict[str, Any]:
    import pyarrow as pa  # noqa: PLC0415
    import pyarrow.parquet as pq  # noqa: PLC0415

    path = series_dir(home, s) / "settings.json"
    if not path.exists():
        raise SystemExit(f"Run cv for {s.key} first")
    import json  # noqa: PLC0415

    settings = json.loads(path.read_text())
    lgb = m.lightgbm()
    rows = load_rows(home, store_url)
    refits = month_starts(rows.calendar, WALK_FROM, meta.LIMIT_DAY)
    first = refits[0]
    late = False
    while int(train_mask(rows, first).sum()) < MIN_SIGNALS:
        late = True
        nxt = [t for t in refits if t > first]
        if not nxt:
            raise SystemExit(f"Fewer than {MIN_SIGNALS} labelled signals before any refit")
        first = nxt[0]
    refits = [t for t in refits if t >= first]
    score = np.full(len(rows.cix), np.nan)
    refit_of = np.full(len(rows.cix), -1)
    log = []
    started = time.time()
    model = None
    for k, t in enumerate(refits):
        end = refits[k + 1] if k + 1 < len(refits) else len(rows.calendar)
        train = train_mask(rows, t)
        model = fit(lgb, rows, s, train, settings["params"], int(settings["trees"]))
        serve = (rows.cix >= t) & (rows.cix < end)
        if serve.any():
            score[serve] = model.predict(rows.X[serve])
            refit_of[serve] = t
        log.append({"refit": str(rows.calendar[t]), "train_rows": int(train.sum()), "scored": int(serve.sum())})
        m.emit(stage="walk", series=s.key, refit=str(rows.calendar[t]), k=k + 1, of=len(refits), train=int(train.sum()))
    assert model is not None
    model.save_model(str(series_dir(home, s) / "last_model.txt"))
    table = {
        "rule": rows.sig["rule"].tolist(),
        "symbol": rows.sig["symbol"].tolist(),
        "instrument_id": rows.sig["instrument_id"].tolist(),
        "day": rows.sig["day"],
        "first": rows.sig["first"].astype(bool),
        "score": score,
        "refit": np.where(refit_of >= 0, rows.calendar[np.maximum(refit_of, 0)], np.datetime64("NaT", "D")),
        "y_ret": rows.y_ret,
        "y_win": rows.y_win,
    }
    pq.write_table(pa.table(table), series_dir(home, s) / "walk.parquet")
    summary = {
        "series": s.key,
        "first_refit": str(rows.calendar[first]),
        "started_late": late,
        "refits": len(refits),
        "scored": int(np.isfinite(score).sum()),
        "seconds": round(time.time() - started, 1),
        "log": log,
    }
    m.write_json(series_dir(home, s) / "walk.json", summary)
    return {k: v for k, v in summary.items() if k != "log"}


def stored_scores(home: Path, s: MetaSeries, rows: Rows) -> np.ndarray:
    import pyarrow.parquet as pq  # noqa: PLC0415

    path = series_dir(home, s) / "walk.parquet"
    if not path.exists():
        raise SystemExit(f"Run walk for {s.key} first")
    t = pq.read_table(path)
    got = {(r, str(d), i): v for r, d, i, v in zip(t["rule"].to_pylist(), t["day"].to_pylist(), t["instrument_id"].to_pylist(),
                                                     t["score"].to_numpy(zero_copy_only=False))}
    return np.array([got.get((r, str(d), str(i)), np.nan) for r, d, i in zip(rows.sig["rule"], rows.sig["day"], rows.sig["instrument_id"])],
                    dtype=float)


# ---------------------------------------------------------------------------
# Report (§6, §7, §9)


def month_bootstrap_auc(score: np.ndarray, y: np.ndarray, months: np.ndarray, n: int = BOOTSTRAP, seed: int = SEED) -> dict[str, Any]:
    """AUC with a block bootstrap by month: p = share of resampled AUCs at or below 0.5."""
    ok = np.isfinite(score) & np.isfinite(y)
    score, y, months = score[ok], y[ok], months[ok]
    base = m.auc(score, y)
    blocks = [np.flatnonzero(months == mo) for mo in np.unique(months)]
    if not blocks or not math.isfinite(base):
        return {"auc": base, "n": int(ok.sum()), "p": None, "ci95": None}
    rng = np.random.default_rng(seed)
    vals = []
    for _ in range(n):
        pick = np.concatenate([blocks[j] for j in rng.integers(0, len(blocks), len(blocks))])
        v = m.auc(score[pick], y[pick])
        if math.isfinite(v):
            vals.append(v)
    arr = np.array(vals)
    return {
        "auc": base,
        "n": int(ok.sum()),
        "months": len(blocks),
        "p": float((arr <= 0.5).mean()) if len(arr) else None,
        "ci95": [float(np.quantile(arr, 0.025)), float(np.quantile(arr, 0.975))] if len(arr) else None,
    }


def trade_key(t: dict[str, Any]) -> tuple[str, str]:
    return (t["symbol"], t["entry_day"])


def removed_trades(as_is: list[dict[str, Any]], filtered: list[dict[str, Any]]) -> dict[str, Any]:
    kept = {trade_key(t) for t in filtered}
    gone = [t for t in as_is if trade_key(t) not in kept and t.get("return") is not None]
    gone.sort(key=lambda t: t["return"])
    slim = lambda t: {"symbol": t["symbol"], "entry_day": t["entry_day"], "exit_day": t["exit_day"], "return": t["return"]}  # noqa: E731
    return {
        "count": len(gone),
        "losses_avoided": [slim(t) for t in gone if t["return"] < 0][:10],
        "wins_missed": [slim(t) for t in reversed(gone) if t["return"] > 0][:10],
    }


def year_row(a: dict[str, Any]) -> dict[str, Any]:
    closed = [t for t in a["trades"] if t.get("return") is not None]
    return {
        "return": a["total_return"],
        "max_drawdown": a["max_drawdown"],
        "sharpe": a["sharpe"],
        "trades": len(a["trades"]),
        "win_rate": float(np.mean([t["return"] > 0 for t in closed])) if closed else None,
    }


def pass_lines(auc: dict[str, Any], rule_test: dict[str, Any], filt_test: dict[str, Any], rule_years: dict[str, Any], filt_years: dict[str, Any]) -> list[dict[str, Any]]:
    """§7, 2022-2024 alone."""
    def pos(years: dict[str, Any]) -> int:
        return sum(1 for y in TEST_YEARS if (years[str(y)]["return"] or 0) > 0)

    rs, fs = rule_test["sharpe"], filt_test["sharpe"]
    rd, fd = rule_test["max_drawdown"], filt_test["max_drawdown"]
    rt, ft = rule_test["total_return"], filt_test["total_return"]
    return [
        {"test": "1. pooled out-of-sample AUC >= 0.55 and above 0.5 with p < 0.05 (block bootstrap by month)",
         "value": f"AUC {fmt(auc['auc'])}, p {fmt(auc['p'])}",
         "passed": bool(auc["auc"] is not None and auc["auc"] >= 0.55 and auc["p"] is not None and auc["p"] < 0.05)},
        {"test": "2. Sharpe of the filtered portfolio >= rule's + 0.2", "value": f"{fmt(fs, 2)} vs {fmt(rs, 2)}",
         "passed": bool(fs is not None and rs is not None and fs >= rs + 0.2)},
        {"test": "3. max drawdown of the filtered portfolio <= rule's", "value": f"{pct(fd)} vs {pct(rd)}",
         "passed": bool(fd is not None and rd is not None and fd <= rd + 1e-12)},
        # 90% of a negative total would ask for more than the rule: read as within 10% of its size.
        {"test": "4. total return of the filtered portfolio >= 90% of the rule's", "value": f"{pct(ft)} vs {pct(rt)}",
         "passed": bool(ft is not None and rt is not None and ft >= rt - 0.1 * abs(rt))},
        {"test": "5. positive in at least as many of 2022, 2023, 2024 as the rule", "value": f"{pos(filt_years)} vs {pos(rule_years)}",
         "passed": pos(filt_years) >= pos(rule_years)},
    ]


def calibration(score: np.ndarray, y: np.ndarray, bins: int = 10) -> list[dict[str, Any]]:
    ok = np.isfinite(score) & np.isfinite(y)
    s, t = score[ok], y[ok]
    if not len(s):
        return []
    edges = np.quantile(s, np.linspace(0, 1, bins + 1))
    out = []
    for k in range(bins):
        sel = (s >= edges[k]) & ((s < edges[k + 1]) if k < bins - 1 else (s <= edges[k + 1]))
        if sel.any():
            out.append({"bin": k + 1, "n": int(sel.sum()), "mean_score": float(s[sel].mean()), "win_rate": float(t[sel].mean())})
    return out


def importance(home: Path, s: MetaSeries, rows: Rows) -> dict[str, Any]:
    lgb = m.lightgbm()
    path = series_dir(home, s) / "last_model.txt"
    if not path.exists():
        return {}
    model = lgb.Booster(model_file=str(path))
    gain = model.feature_importance(importance_type="gain")
    a, _ = year_span(rows.calendar, TEST_YEARS[0])
    sel = rows.cix >= a
    contrib = model.predict(rows.X[sel], pred_contrib=True)[:, :-1] if sel.any() else np.zeros((0, len(rows.features)))
    shap = np.abs(contrib).mean(axis=0) if len(contrib) else np.zeros(len(rows.features))
    order = np.argsort(-gain)[:20]
    return {
        "model": "the last walk-forward refit",
        "gain": [{"feature": rows.features[k], "gain": float(gain[k])} for k in order],
        "shap": [{"feature": rows.features[k], "mean_abs": float(shap[k])} for k in np.argsort(-shap)[:20]],
    }


def stage_report(home: Path, store_url: str | None, s: MetaSeries) -> dict[str, Any]:
    import json  # noqa: PLC0415

    settings = json.loads((series_dir(home, s) / "settings.json").read_text())
    walk = json.loads((series_dir(home, s) / "walk.json").read_text())
    rows = load_rows(home, store_url)
    score = stored_scores(home, s, rows)
    first = rows.labelled_first()
    months = rows.sig["day"].astype("datetime64[M]")
    years = rows.sig["day"].astype("datetime64[Y]").astype(int) + 1970
    report: dict[str, Any] = {
        "series": s.key,
        "objective": s.objective,
        "made_at": datetime.now(timezone.utc).isoformat(),
        "code_version": CODE_VERSION,
        "counts": meta.counts(rows.sig),
        "excluded_signals": [{"rule": r, "symbol": sym, "day": d} for r, sym, d in sorted(meta.BAD_ADJUSTMENTS)],
        "settings": {k: settings[k] for k in ("params", "trees", "cv_trees", "chosen_by")},
        "fold_trees": settings.get("fold_trees"),
        "fold_trees_used": settings.get("fold_trees_used"),
        "cv_grid": [{**{k: g[k] for k in GRID[0]}, "mean_auc": g["mean_auc"], "folds": [(f["year"], f["auc"], f["best_iteration"]) for f in g["folds"]]}
                    for g in settings["grid"]],
        "thresholds": {
            r: {k: v for k, v in t.items() if k in ("p_star", "p_star_high", "as_is_mean_sharpe", "chosen_mean_sharpe", "cutoff_from",
                                                  "signal_days_cv", "own", "trades_as_is", "trades_at_cutoff",
                                                  "keep_share", "keep_floor_met")}
            for r, t in settings["thresholds"].items()
        },
        "walk": {k: walk[k] for k in ("first_refit", "started_late", "refits", "scored")},
        "auc_by_year": {},
        "calibration": calibration(score[first & (years >= TEST_YEARS[0])], rows.y_win[first & (years >= TEST_YEARS[0])]),
        "importance": importance(home, s, rows),
        "rules": {},
    }
    for rule in MODEL_RULES:
        sel = first & rows.rule_rows(rule)
        report["auc_by_year"][rule] = {str(y): m.auc(score[sel & (years == y)], rows.y_win[sel & (years == y)]) for y in REPORT_YEARS}
    for rule in PORTFOLIO_RULES:
        th = settings["thresholds"][rule]
        p, high = th["p_star"], th["p_star_high"]
        keep = keep_at(score, p)
        sizes = tier_sizes(score, p, high) if high is not None else None
        per_year: dict[str, Any] = {}
        accounts: dict[str, list[dict[str, Any]]] = {"rule": [], "filter": []}
        for y in REPORT_YEARS:
            span = year_span(rows.calendar, y)
            a = account(rows, rule, *span)
            f = account(rows, rule, *span, keep=keep)
            z = account(rows, rule, *span, keep=keep, sizes=sizes) if sizes is not None else None
            per_year[str(y)] = {
                "rule": year_row(a),
                "filter": year_row(f),
                **({"sized": year_row(z)} if z is not None else {}),
                "removed": removed_trades(a["trades"], f["trades"]),
                "tuning": y in CV_YEARS,
            }
            if y in TEST_YEARS:
                accounts["rule"].append(a)
                accounts["filter"].append(f)
        test_sel = first & rows.rule_rows(rule) & (years >= TEST_YEARS[0])
        auc = month_bootstrap_auc(score[test_sel], rows.y_win[test_sel], months[test_sel])
        rule_test, filt_test = chained(accounts["rule"]), chained(accounts["filter"])
        lines = pass_lines(auc, rule_test, filt_test, {k: v["rule"] for k, v in per_year.items()}, {k: v["filter"] for k, v in per_year.items()})
        passed = all(line["passed"] for line in lines)
        entry = {
            "app_key": APP_KEYS[rule],
            "p_star": p,
            "p_star_high": high,
            "cutoff_from": th.get("cutoff_from", "own"),
            "signal_days_cv": th.get("signal_days_cv"),
            "years": per_year,
            "test_2022_2024": {"auc": auc, "rule": rule_test, "filter": filt_test},
            "pass_lines": lines,
            "passed": passed,
        }
        if not passed and rule == "cap_strict":
            ci = auc.get("ci95")
            thin = auc["n"] < 100 or (ci is not None and ci[1] - ci[0] > 0.2)
            entry["data_note"] = (
                f"{auc['n']} labelled signal days in 2022-2024 over {auc.get('months')} months; AUC 95% interval "
                f"{fmt(ci[0]) if ci else '-'} to {fmt(ci[1]) if ci else '-'}. "
                + ("Too few signals to tell: the fail is mainly for lack of data." if thin else "Enough signals to judge: the fail is on the merits.")
            )
        report["rules"][rule] = entry
        m.emit(stage="report", series=s.key, rule=rule, passed=passed, auc=auc["auc"])
    out = out_dir(home)
    m.write_json(out / f"report_{s.key}.json", report)
    (out / f"report_{s.key}.md").write_text(markdown(report))
    return {"series": s.key, "passed": {r: report["rules"][r]["passed"] for r in PORTFOLIO_RULES}}


def fmt(x: Any, n: int = 3) -> str:
    return "-" if x is None or (isinstance(x, float) and not math.isfinite(x)) else f"{x:.{n}f}"


def pct(x: Any) -> str:
    return "-" if x is None or (isinstance(x, float) and not math.isfinite(x)) else f"{100 * x:.2f}%"


def fold_trees_note(r: dict[str, Any]) -> str:
    early = r["fold_trees"]
    used = r.get("fold_trees_used") or {y: max(int(t), MIN_TREES) for y, t in early.items()}
    parts = ", ".join(f"{y}: early stopping {early[y]}, scored with {used.get(y, early[y])}" for y in early)
    return (f"Fold trees ({parts}). The folds the cut-offs are tuned on use the refits' floor of {MIN_TREES} trees, "
            "so the score scale they are chosen on is the one they are used on.")


def markdown(r: dict[str, Any]) -> str:
    L = [f"# Meta-labeling v1, series `{r['series']}` ({r['objective']})", "",
         "Pass or fail is judged on 2022-2024 alone; 2019-2021 were used for tuning.", "",
         "## Signals left out", ""]
    L += [f"- {e['rule']} {e['symbol']} {e['day']}: false signal from a bad vendor adjustment after a 2020 spin-off" for e in r["excluded_signals"]]
    L += ["", "## Signal counts (first true days)", "", meta.counts_markdown(r["counts"]), "",
          "## Settings", "", f"Chosen by {r['settings']['chosen_by']}; {r['settings']['trees']} trees.", "",
          *([fold_trees_note(r), ""] if r.get("fold_trees") else []),
          "| leaves | min in leaf | L2 | mean AUC |", "| --- | --- | --- | --- |"]
    L += [f"| {g['num_leaves']} | {g['min_data_in_leaf']} | {g['lambda_l2']} | {fmt(g['mean_auc'])} |" for g in r["cv_grid"]]
    L += ["", "## Cut-offs (chosen on 2019-2021)", "", "| rule | distinct signal days 2019-2021 | cut-off from | p* | p*_high | own p* (if it had enough days) |",
          "| --- | --- | --- | --- | --- | --- |"]
    L += [f"| {rr} | {t.get('signal_days_cv')} | {t.get('cutoff_from')} | {t['p_star']} | {t['p_star_high']} | {(t.get('own') or {}).get('p_star')} |"
          for rr, t in r["thresholds"].items() if rr != "pooled"]
    L += ["", "A tuning year the cut-off leaves without trades counts as Sharpe 0 (cash). A cut-off must keep at least "
          f"{MIN_KEEP_SHARE:.0%} of the trades over 2019-2021 (pooled over the five rules for the pooled cut-off).", "",
          "| rule | trades as is (2019 / 2020 / 2021) | trades at its cut-off | share kept | mean Sharpe as is | at its cut-off |",
          "| --- | --- | --- | --- | --- | --- |"]
    L += [f"| {rr} | {' / '.join(str(v) for v in (t.get('trades_as_is') or {}).values())} | "
          f"{' / '.join(str(v) for v in (t.get('trades_at_cutoff') or {}).values())} | {pct(t.get('keep_share'))}"
          f"{'' if t.get('keep_floor_met', True) else ' (no cut-off kept 40%: lowest used)'} | {fmt(t.get('as_is_mean_sharpe'), 2)} | "
          f"{fmt(t.get('chosen_mean_sharpe'), 2)} |"
          for rr, t in r["thresholds"].items() if rr != "pooled"]
    pooled = r["thresholds"].get("pooled") or {}
    if pooled:
        L += ["", f"Pooled cut-off (all five rules): p* {pooled.get('p_star')}, keeps {pct(pooled.get('keep_share'))} of their trades"
              f"{'' if pooled.get('keep_floor_met', True) else ' (no cut-off kept 40%: lowest used)'}."]
    w = r["walk"]
    L += ["", f"Walk-forward: first refit {w['first_refit']}{' (started late: fewer than 1,500 signals before 2019)' if w['started_late'] else ''}, "
          f"{w['refits']} refits, {w['scored']} signal days scored.", "", "## AUC by year (first true days)", "",
          "| rule | " + " | ".join(map(str, REPORT_YEARS)) + " |", "| --- |" + " --- |" * len(REPORT_YEARS)]
    L += [f"| {rule} | " + " | ".join(fmt(v) for v in ys.values()) + " |" for rule, ys in r["auc_by_year"].items()]
    for rule, e in r["rules"].items():
        L += ["", f"## {rule} ({'PASSES' if e['passed'] else 'does not pass'})", "",
              f"Filter: score >= {e['p_star']}; two-tier size: $2,000 at >= {e['p_star_high']}, $1,000 below (reported only). "
              f"Cut-offs from {'this rule alone' if e['cutoff_from'] == 'own' else 'all five rules pooled'}: "
              f"{e['signal_days_cv']} distinct signal days in 2019-2021 (own cut-off needs {MIN_OWN_DAYS}).", "",
              "| year | rule return | filter return | rule DD | filter DD | rule Sharpe | filter Sharpe | rule trades | filter trades | rule win | filter win | removed |",
              "| --- |" + " --- |" * 11]
        for y, v in e["years"].items():
            a, f = v["rule"], v["filter"]
            L.append(f"| {y}{' (tuning)' if v['tuning'] else ''} | {pct(a['return'])} | {pct(f['return'])} | {pct(a['max_drawdown'])} | {pct(f['max_drawdown'])} | "
                     f"{fmt(a['sharpe'], 2)} | {fmt(f['sharpe'], 2)} | {a['trades']} | {f['trades']} | {pct(a['win_rate'])} | {pct(f['win_rate'])} | {v['removed']['count']} |")
        L += ["", "Pass bar, 2022-2024:", ""]
        L += [f"- {'PASS' if x['passed'] else 'FAIL'} {x['test']}: {x['value']}" for x in e["pass_lines"]]
        if e.get("data_note"):
            L += ["", e["data_note"]]
        losses = [t for v in e["years"].values() if not v["tuning"] for t in v["removed"]["losses_avoided"]]
        wins = [t for v in e["years"].values() if not v["tuning"] for t in v["removed"]["wins_missed"]]
        L += ["", "Largest losses avoided (2022-2024): " + (", ".join(f"{t['symbol']} {t['entry_day']} {pct(t['return'])}" for t in sorted(losses, key=lambda t: t['return'])[:10]) or "none"),
              "", "Largest wins missed (2022-2024): " + (", ".join(f"{t['symbol']} {t['entry_day']} {pct(t['return'])}" for t in sorted(wins, key=lambda t: -t['return'])[:10]) or "none")]
    L += ["", "## Calibration (2022-2024 first true days)", "", "| bin | n | mean score | win rate |", "| --- | --- | --- | --- |"]
    L += [f"| {c['bin']} | {c['n']} | {fmt(c['mean_score'])} | {pct(c['win_rate'])} |" for c in r["calibration"]]
    imp = r.get("importance") or {}
    if imp:
        L += ["", f"## Feature importance ({imp['model']})", "", "Gain: " + ", ".join(f"{g['feature']}" for g in imp["gain"][:15]),
              "", "Mean |SHAP| on 2022-2024: " + ", ".join(f"{g['feature']}" for g in imp["shap"][:15])]
    L += ["", "Holdout (2025-01-02 on): not scored here; only a rule that passes gets it, once."]
    return "\n".join(L) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m lab.meta_model")
    ap.add_argument("stage", choices=["cv", "walk", "report"])
    ap.add_argument("--home", required=True, help="the companion's home folder")
    ap.add_argument("--series", choices=sorted(SERIES), default="win")
    ap.add_argument("--store-url", default=os.environ.get("DATABASE_URL"), help="local store, for daily bars")
    a = ap.parse_args(argv)
    home, s = Path(a.home), SERIES[a.series]
    started = time.time()
    if a.stage == "cv":
        result = stage_cv(home, a.store_url, s)
    elif a.stage == "walk":
        result = stage_walk(home, a.store_url, s)
    else:
        result = stage_report(home, a.store_url, s)
    # A stage's result may carry its own "seconds" (walk): the run's total goes under its own key.
    extra = {k: v for k, v in result.items() if k not in ("stage", "done", "total_seconds")}
    m.emit(stage=a.stage, done=True, total_seconds=round(time.time() - started, 1), **extra)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
