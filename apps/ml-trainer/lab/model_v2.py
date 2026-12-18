"""v2 report: baselines, portfolios and the §5 pass bar (docs/ml/ml_model_spec_v2.md, §10 readings).

Training, refits and the holdout are lab.model's (the v2 series are ordinary ``Series`` with a
lambdarank / binary objective, rank-only features or event rows). This module adds what v2 reports:

- rank series: IC and top-10 portfolios beside −rev_ret_5_1, the v1 ``-noix`` series, the
  equal-weighted universe and SPY;
- event series: IC within event rows (days with ≥ 10 rows; a pooled IC per month as a secondary
  number) and the S00429-shaped event portfolio (top 3 a day, $2,000 each on $10,000, at most 5 open,
  picks that don't fit skipped) beside the rule taken in random order (20 seeds), the two flags and
  the deepest 1-day drop;
- the §5 pass tests on 2022-2024 alone, the §6 holdout checks when the holdout was run, and a
  summary page over the four series (``python -m lab.model_v2 summary --home …``).
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import numpy as np

from lab import model as m

V1_BEST = "ml_v1-lgbm-xs5-sp500-noix"
V2_KEYS = ("ml_v2-rank-xs5-sp500", "ml_v2-rank-xs10-sp500", "ml_v2-event-hit10-sp500", "ml_v2-event-fwd5-sp500")
PASS_YEARS = ("2022", "2023", "2024")
EVENT_TOP = 3
EVENT_SLOTS = 5
EVENT_SIZE = 2000.0
EVENT_CAPITAL = 10000.0
RANDOM_SEEDS = 20
DD_LIMIT = 1.25
T_MIN = 2.0


# ---------------------------------------------------------------------------
# Event portfolio (§5, reading 4)


def calendar_ix(data: m.Data) -> np.ndarray:
    """Per row, its day's index in the full trading calendar."""
    cal = data.calendar if data.calendar is not None else data.days
    return np.searchsorted(cal, data.days[data.day_ix])


def event_portfolio(data: m.Data, rows: np.ndarray, score: np.ndarray, *, cost: float = m.COST_PER_SIDE) -> dict[str, Any]:
    """Each signal day buy the top 3 rows by score at the next open, $2,000 each, held 5 trading
    days (exit at the close of day t+5, return y_fwd_ret_5 less 5 bp a side), at most 5 open.
    Picks that don't fit are skipped, not queued. P&L is booked at exit on $10,000 (no compounding
    of the position size, as S00429)."""
    hold = data.hold
    cal = data.calendar if data.calendar is not None else data.days
    cix = calendar_ix(data)
    rows = rows[np.isfinite(score[rows]) & np.isfinite(data.ret5[rows])]
    if len(rows) == 0:
        return {"trades": 0}
    order = rows[np.lexsort((-score[rows], cix[rows]))]  # by day, best score first
    bounds = np.flatnonzero(np.r_[True, cix[order][1:] != cix[order][:-1], True])
    entries: list[int] = []  # signal calendar index of each open-or-closed position
    pnl = np.zeros(len(cal) + hold + 1)
    picked: list[int] = []
    for a, b in zip(bounds[:-1], bounds[1:]):
        c = int(cix[order[a]])
        entries = [e for e in entries if e > c - hold]  # still open at this day's close
        open_now = len(entries)
        k = min(EVENT_TOP, EVENT_SLOTS - open_now, b - a)
        for r in order[a : a + max(0, k)]:
            entries.append(c)
            picked.append(int(r))
            pnl[c + hold] += EVENT_SIZE * ((1 + data.ret5[r]) * (1 - cost) / (1 + cost) - 1)
    first = int(cix[order[0]]) + 1
    last = min(int(cix[order[-1]]) + hold, len(cal) - 1)
    daily = pnl[first : last + 1]
    equity = EVENT_CAPITAL + np.cumsum(daily)
    years = len(daily) / 252
    peak = np.maximum.accumulate(np.r_[EVENT_CAPITAL, equity])[1:]
    prev = np.r_[EVENT_CAPITAL, equity[:-1]]
    ret = daily / prev
    day_years = cal[first : last + 1].astype("datetime64[Y]").astype(int) + 1970
    by_year = {}
    for y in np.unique(day_years):
        sel = np.flatnonzero(day_years == y)
        by_year[str(int(y))] = float(daily[sel].sum() / prev[sel[0]])
    sd = ret.std()
    return {
        "trades": len(picked),
        "annual_return": float((equity[-1] / EVENT_CAPITAL) ** (1 / years) - 1) if years > 0 and equity[-1] > 0 else None,
        "total_return": float(equity[-1] / EVENT_CAPITAL - 1),
        "volatility": float(sd * np.sqrt(252)),
        "sharpe": float(ret.mean() / sd * np.sqrt(252)) if sd > 0 else None,
        "max_drawdown": float((1 - equity / peak).max()),
        "risk_from": "daily equity with P&L booked at exit",
        "by_year": by_year,
        "picked": picked,
    }


def mean_portfolios(runs: list[dict[str, Any]]) -> dict[str, Any]:
    """The random-order rule: each number averaged over the seeds."""
    keys = ("annual_return", "total_return", "volatility", "sharpe", "max_drawdown", "trades")
    out: dict[str, Any] = {k: m.mean_of([r.get(k) for r in runs]) for k in keys}
    years = sorted({y for r in runs for y in r.get("by_year", {})})
    out["by_year"] = {y: m.mean_of([r.get("by_year", {}).get(y) for r in runs]) for y in years}
    out["seeds"] = len(runs)
    return out


def type_share(data: m.Data, picked: list[int]) -> dict[str, float | None]:
    """Share of each event type among the picks (a pick can be more than one type)."""
    if not picked:
        return {t: None for t in m.EVENT_TYPES}
    masks = m.event_masks(data)
    idx = np.array(picked)
    return {t: float(masks[t][idx].mean()) for t in m.EVENT_TYPES}


# ---------------------------------------------------------------------------
# IC extras (reading 6)


def monthly_pooled_ic(data: m.Data, rows: np.ndarray, score: np.ndarray, y: np.ndarray) -> dict[str, Any]:
    """All rows of a month ranked together: one IC per month (secondary to the daily IC)."""
    ok = rows[np.isfinite(score[rows]) & np.isfinite(y[rows])]
    months = data.days[data.day_ix[ok]].astype("datetime64[M]")
    ics = np.array([m.spearman(score[ok[months == mo]], y[ok[months == mo]]) for mo in np.unique(months)])
    good = ics[np.isfinite(ics)]
    return {
        "months": int(len(good)),
        "mean_ic": float(good.mean()) if len(good) else None,
        "nw_t": m.newey_west_t(good, lags=1),
        "pct_positive": float((good > 0).mean()) if len(good) else None,
    }


def ic_against(data: m.Data, rows: np.ndarray, score: np.ndarray, y: np.ndarray, label: str) -> dict[str, Any]:
    ok = rows[np.isfinite(score[rows]) & np.isfinite(y[rows])]
    _, ics, spreads = m.daily_ic(data.day_ix[ok], score[ok], y[ok])
    return {"label": label, **m.ic_summary(ics, spreads)}


# ---------------------------------------------------------------------------
# Baselines and §5


def flag_score(data: m.Data, flag: str) -> np.ndarray:
    """A 0/1 flag; ties break by the deepest 1-day drop (reading 4)."""
    return data.col(flag).astype(float) - 1e-6 * np.nan_to_num(data.col("rev_ret_1").astype(float))


def best(items: dict[str, dict[str, Any]], key: str) -> tuple[str | None, dict[str, Any] | None]:
    ok = {n: v for n, v in items.items() if v.get(key) is not None}
    if not ok:
        return None, None
    name = max(ok, key=lambda n: ok[n][key])
    return name, ok[name]


def pass_tests(block: dict[str, Any]) -> dict[str, Any]:
    """§5 on one period (2022-2024 alone), with reading 7 (best baseline per test) and reading 8."""
    model_ic, model_pf = block["model"], block["portfolio"]["model"]
    ic_name, ic_best = best(block["baselines"], "mean_ic")
    pf_name, pf_best = best({k: v for k, v in block["portfolio"].items() if k != "model"}, "annual_return")
    t1 = (
        model_ic.get("mean_ic") is not None
        and ic_best is not None
        and model_ic["mean_ic"] > ic_best["mean_ic"]
        and (model_ic.get("nw_t") or -np.inf) >= T_MIN
    )
    a, dd = model_pf.get("annual_return"), model_pf.get("max_drawdown")
    t2 = (
        a is not None
        and pf_best is not None
        and a > pf_best["annual_return"]
        and dd is not None
        and pf_best.get("max_drawdown") is not None
        and dd <= DD_LIMIT * pf_best["max_drawdown"]
    )
    years = {y: model_pf.get("by_year", {}).get(y) for y in PASS_YEARS}
    t3 = sum(1 for v in years.values() if v is not None and v > 0) >= 2
    return {
        "ic": {"passed": bool(t1), "model": model_ic.get("mean_ic"), "nw_t": model_ic.get("nw_t"), "best_baseline": ic_name, "baseline_ic": ic_best and ic_best["mean_ic"]},
        "portfolio": {"passed": bool(t2), "model": a, "model_max_drawdown": dd, "best_baseline": pf_name,
                      "baseline_annual": pf_best and pf_best["annual_return"], "baseline_max_drawdown": pf_best and pf_best.get("max_drawdown")},
        "years": {"passed": bool(t3), "by_year": years},
        "passed": bool(t1 and t2 and t3),
    }


def period_block(data: m.Data, series: m.Series, rows: np.ndarray, score: np.ndarray, home: Path) -> dict[str, Any]:
    scored = rows[np.isfinite(score[rows])]
    block: dict[str, Any] = {"model": m.evaluate(data, scored, score, series.key), "baselines": {}, "portfolio": {}, "extra": {}}
    if series.events_only:
        baselines = {
            "ix_capitulation (S00429 flag)": flag_score(data, "ix_capitulation"),
            "ix_oversold_uptrend (S00402 flag)": flag_score(data, "ix_oversold_uptrend"),
            "−rev_ret_1 (deepest drop first)": -data.col("rev_ret_1").astype(float),
        }
        for name, b in baselines.items():
            block["baselines"][name] = m.evaluate(data, rows[np.isfinite(b[rows])], b, name)
        pf = event_portfolio(data, scored, score)
        block["event_types_in_picks"] = type_share(data, pf.pop("picked", []))
        block["portfolio"]["model"] = pf
        rng_runs = []
        for seed in range(RANDOM_SEEDS):
            rnd = np.random.default_rng(m.SEED + seed).random(len(data.y))
            r = event_portfolio(data, rows, rnd)
            r.pop("picked", None)
            rng_runs.append(r)
        block["portfolio"]["all event rows, random order (20 seeds)"] = mean_portfolios(rng_runs)
        for name, b in baselines.items():
            sel = rows
            if "flag" in name:
                # A flag as a strategy buys only flagged rows (S00429 / S00402 shape).
                col = "ix_capitulation" if "S00429" in name else "ix_oversold_uptrend"
                sel = rows[data.col(col)[rows] == 1]
            r = event_portfolio(data, sel, b)
            r.pop("picked", None)
            block["portfolio"][name] = r
        block["extra"]["monthly_pooled_ic"] = monthly_pooled_ic(data, scored, score, data.y)
        for name, col in m.SECONDARY.items():
            if series.target == name:
                for c in col:
                    block["extra"][f"ic_vs_{c}"] = ic_against(data, scored, score, data.col(c), c)
        return block
    rev = -data.col("rev_ret_5_1").astype(float)
    v1 = m.stored_scores(home, m.SERIES[V1_BEST], data)
    baselines = {"−rev_ret_5_1 (reversal)": rev}
    if np.isfinite(v1[rows]).any():
        baselines[f"{V1_BEST} (v1 best)"] = v1
    for name, b in baselines.items():
        block["baselines"][name] = m.evaluate(data, rows[np.isfinite(b[rows])], b, name)
    block["portfolio"]["model"] = m.portfolio(data, scored, score)
    for name, b in baselines.items():
        block["portfolio"][f"top10 by {name}"] = m.portfolio(data, rows[np.isfinite(b[rows])], b)
    block["portfolio"]["equal-weighted universe"] = m.equity_stats(data, m.benchmark_sleeves(data, scored, "ew"))
    block["portfolio"]["SPY"] = m.equity_stats(data, m.benchmark_sleeves(data, scored, "spy"))
    return block


def event_counts(data: m.Data) -> dict[str, dict[str, int]]:
    d = data.days[data.day_ix]
    before = d < np.datetime64(m.HOLDOUT_FROM)
    years = d.astype("datetime64[Y]").astype(int) + 1970
    masks = m.event_masks(data)
    any_event = m.event_rows(data)
    out = {}
    for y in np.unique(years[before]):
        sel = before & (years == y)
        out[str(int(y))] = {"event_rows": int((any_event & sel).sum()), **{t: int((masks[t] & sel).sum()) for t in m.EVENT_TYPES}}
    return out


def holdout_checks(report: dict[str, Any]) -> dict[str, Any]:
    """§6: the holdout keeps at least half the 2022-2024 IC and keeps beating the best baseline portfolio."""
    recent, hold = report["periods"]["walk_2022_2024"], report["periods"]["holdout"]
    ric, hic = recent["model"].get("mean_ic"), hold["model"].get("mean_ic")
    ic_ok = ric is not None and hic is not None and hic >= ric / 2
    name, pf_best = best({k: v for k, v in hold["portfolio"].items() if k != "model"}, "annual_return")
    a = hold["portfolio"]["model"].get("annual_return")
    pf_ok = a is not None and pf_best is not None and a > pf_best["annual_return"]
    return {"ic": {"passed": bool(ic_ok), "holdout": hic, "recent": ric}, "portfolio": {"passed": bool(pf_ok), "model": a, "best_baseline": name,
            "baseline_annual": pf_best and pf_best["annual_return"]}, "passed": bool(ic_ok and pf_ok)}


def stage_report_v2(home: Path, series: m.Series) -> dict[str, Any]:
    settings = m.frozen_settings(home, series)
    holdout = m.models_dir(home, series.key) / "holdout.json"
    holdout_done = holdout.exists() and "finished_at" in json.loads(holdout.read_text())
    lgb = m.lightgbm()
    data = m.load(home, series)
    score = m.stored_scores(home, series, data)
    sets = m.periods(data, holdout_done)
    report: dict[str, Any] = {
        "series": series.key,
        "spec": "v2",
        "settings": {k: settings.get(k) for k in ("params", "trees", "cv_trees", "min_trees_applied", "frozen_at", "chosen_by")},
        "grid": settings["grid"],
        "files": data.files,
        "event_counts": event_counts(data) if series.events_only else None,
        "periods": {},
    }
    for name, rows in sets.items():
        report["periods"][name] = period_block(data, series, rows, score, home)
        m.emit(stage="report", period=name, ic=report["periods"][name]["model"]["mean_ic"])
    report["pass"] = pass_tests(report["periods"]["walk_2022_2024"])
    walk_end = int(np.searchsorted(data.days, np.datetime64(m.HOLDOUT_FROM))) - 1
    report["importance"] = m.importance(lgb, data, series, settings, walk_end)
    if holdout_done:
        report["holdout_checks"] = holdout_checks(report)
        report["holdout_run"] = json.loads(holdout.read_text())
    promoted = report["pass"]["passed"] and holdout_done and report["holdout_checks"]["passed"]
    if not report["pass"]["passed"]:
        why = "failed §5 on 2022-2024; holdout not scored (§6)"
    elif not holdout_done:
        why = "passed §5 on 2022-2024; holdout not scored yet (§6)"
    else:
        why = "holdout checks " + ("passed" if promoted else "failed") + " (§6)"
    report["verdict"] = {"promoted": bool(promoted), "why": why}
    out_dir = m.models_dir(home, series.key)
    m.write_json(out_dir / "report.json", report)
    (out_dir / "report.md").write_text(markdown_v2(report))
    m.emit(stage="report", done=True, verdict=report["verdict"], passed=report["pass"]["passed"])
    return report


# ---------------------------------------------------------------------------
# Markdown


def ok(x: bool) -> str:
    return "PASS" if x else "FAIL"


def markdown_v2(r: dict[str, Any]) -> str:
    f, p = m.fmt, m.pct
    v = r["verdict"]
    lines = [f"# {r['series']} — v2 report", "", f"**Verdict: {'promoted' if v['promoted'] else 'not promoted'}** — {v['why']}.", ""]
    s = r["settings"]
    params = s["params"]
    keys = [k for k in ("objective", "num_leaves", "min_data_in_leaf", "learning_rate", "lambda_l2", "feature_fraction", "bagging_fraction") if k in params]
    lines += ["## Settings (frozen before 2022-2024 was looked at)", "",
              f"Frozen {s['frozen_at']}; {s['trees']} trees" + (f" (CV chose {s['cv_trees']}; the 50-tree floor applied)" if s.get("min_trees_applied") else "") + "; "
              + ", ".join(f"{k} {params[k]}" for k in keys) + f". Chosen by {s['chosen_by']}.", ""]
    gkeys = [k for k in r["grid"][0] if k not in ("folds", "mean_ic", "mean_auc")]
    metric = "mean_auc" if "mean_auc" in r["grid"][0] else "mean_ic"
    lines += ["| " + " | ".join(gkeys) + " | 2019 | 2020 | 2021 | " + ("mean AUC" if metric == "mean_auc" else "mean IC") + " |", "|" + "---|" * (len(gkeys) + 4)]
    for g in r["grid"]:
        folds = {x["year"]: x.get("auc" if metric == "mean_auc" else "mean_ic") for x in g["folds"]}
        lines.append("| " + " | ".join(str(g[k]) for k in gkeys) + f" | {f(folds.get(2019), 4)} | {f(folds.get(2020), 4)} | {f(folds.get(2021), 4)} | {f(g.get(metric), 4)} |")
    if r.get("event_counts"):
        lines += ["", "## Event rows per year (§4)", "", "| Year | Event rows | " + " | ".join(m.EVENT_TYPES) + " |", "|" + "---|" * (len(m.EVENT_TYPES) + 2)]
        for y, c in r["event_counts"].items():
            lines.append(f"| {y} | {c['event_rows']:,} | " + " | ".join(f"{c[t]:,}" for t in m.EVENT_TYPES) + " |")
    lines += ["", "## Rank IC" + (" within event rows (days with ≥ 10 rows)" if r.get("event_counts") else ""), "", "| Period | Scores | Days | Mean IC | NW t | % days > 0 |", "|---|---|---|---|---|---|"]
    for name, b in r["periods"].items():
        for lab, e in [(r["series"], b["model"]), *b["baselines"].items()]:
            lines.append(f"| {name} | {lab} | {e['days']} | {f(e['mean_ic'], 4)} | {f(e['nw_t'], 2)} | {p(e['pct_positive'])} |")
    extra_lines = []
    for name, b in r["periods"].items():
        mp = b["extra"].get("monthly_pooled_ic")
        if mp:
            extra_lines.append(f"| {name} | pooled per month | {mp['months']} months | {f(mp['mean_ic'], 4)} | {f(mp['nw_t'], 2)} |")
        for k, e in b["extra"].items():
            if k.startswith("ic_vs_"):
                extra_lines.append(f"| {name} | daily, against {e['label']} | {e['days']} days | {f(e['mean_ic'], 4)} | {f(e['nw_t'], 2)} |")
    if extra_lines:
        lines += ["", "Secondary IC numbers (not used by the pass bar):", "", "| Period | IC | Count | Mean IC | NW t |", "|---|---|---|---|---|", *extra_lines]
    title = "event portfolio: top 3 a day, $2,000 each on $10,000, at most 5 open, 5-day hold" if r.get("event_counts") else "top 10 daily, overlapping sleeves"
    lines += ["", f"## Portfolio, {title}, 5 bp a side", "", "| Period | Portfolio | Annual | Vol | Sharpe | Max DD | 2022 | 2023 | 2024 |", "|---|---|---|---|---|---|---|---|---|"]
    for name, b in r["periods"].items():
        for lab, pf in b["portfolio"].items():
            by = pf.get("by_year", {})
            lines.append(f"| {name} | {r['series'] if lab == 'model' else lab} | {p(pf.get('annual_return'))} | {p(pf.get('volatility'))} | {f(pf.get('sharpe'), 2)} | {p(pf.get('max_drawdown'))} | {p(by.get('2022'))} | {p(by.get('2023'))} | {p(by.get('2024'))} |")
    if r.get("event_counts"):
        lines += ["", "## Event types among the model's picks", "", "| Period | " + " | ".join(m.EVENT_TYPES) + " |", "|" + "---|" * (len(m.EVENT_TYPES) + 1)]
        for name, b in r["periods"].items():
            sh = b.get("event_types_in_picks", {})
            lines.append(f"| {name} | " + " | ".join(p(sh.get(t)) for t in m.EVENT_TYPES) + " |")
    w = r["periods"].get("walk_2019_2024")
    if w:
        lines += ["", "## IC by year (walk-forward)", "", "| Year | Mean IC | NW t |", "|---|---|---|"]
        for y, e in w["model"]["by_year"].items():
            lines.append(f"| {y} | {f(e['mean_ic'], 4)} | {f(e['nw_t'], 2)} |")
        lines += ["", "## IC by regime (walk-forward)", "", "| Regime | Days | Mean IC | NW t |", "|---|---|---|---|"]
        for k, e in w["model"]["by_regime"].items():
            lines.append(f"| {k} | {e['days']} | {f(e['mean_ic'], 4)} | {f(e['nw_t'], 2)} |")
    imp = r["importance"]
    lines += ["", f"## Top 20 features (refit {imp['refit']})", "", "| # | By gain | Share | By SHAP | Mean abs |", "|---|---|---|---|---|"]
    for i, (g, sh) in enumerate(zip(imp["gain_top20"], imp["shap_top20"]), start=1):
        lines.append(f"| {i} | {g[0]} | {p(g[1])} | {sh[0]} | {f(sh[1], 5)} |")
    t = r["pass"]
    lines += ["", "## §5 pass bar (2022-2024 alone)", "",
              f"1. IC: {ok(t['ic']['passed'])} — {f(t['ic']['model'], 4)} (NW t {f(t['ic']['nw_t'], 2)}) vs best baseline {t['ic']['best_baseline']} {f(t['ic']['baseline_ic'], 4)}; needs higher and t ≥ 2.0.",
              f"2. Portfolio: {ok(t['portfolio']['passed'])} — {p(t['portfolio']['model'])} a year, max DD {p(t['portfolio']['model_max_drawdown'])} vs best baseline {t['portfolio']['best_baseline']} {p(t['portfolio']['baseline_annual'])}, max DD {p(t['portfolio']['baseline_max_drawdown'])}; needs higher return and DD ≤ 1.25×.",
              f"3. Years: {ok(t['years']['passed'])} — " + ", ".join(f"{y} {p(x)}" for y, x in t["years"]["by_year"].items()) + "; needs 2 of 3 positive.",
              "", f"**§5: {'PASSED' if t['passed'] else 'FAILED'}.**"]
    if "holdout_checks" in r:
        h = r["holdout_checks"]
        lines += ["", "## Holdout (§6)", "",
                  f"- IC kept at least half: {ok(h['ic']['passed'])} — holdout {f(h['ic']['holdout'], 4)} vs 2022-2024 {f(h['ic']['recent'], 4)}.",
                  f"- Portfolio still beats the best baseline: {ok(h['portfolio']['passed'])} — {p(h['portfolio']['model'])} vs {h['portfolio']['best_baseline']} {p(h['portfolio']['baseline_annual'])}."]
    return "\n".join(lines) + "\n"


def summary(home: Path) -> str:
    """One page over the four v2 series (§7)."""
    f, p = m.fmt, m.pct
    lines = ["# ML v2 — summary", "", "| Series | §5 IC | §5 portfolio | §5 years | §5 | Holdout | Verdict |", "|---|---|---|---|---|---|---|"]
    for key in V2_KEYS:
        path = m.models_dir(home, key) / "report.json"
        if not path.exists():
            lines.append(f"| {key} | — | — | — | not run | — | — |")
            continue
        r = json.loads(path.read_text())
        t = r["pass"]
        lines.append(
            f"| {key} | {ok(t['ic']['passed'])} ({f(t['ic']['model'], 4)}, t {f(t['ic']['nw_t'], 2)}) | {ok(t['portfolio']['passed'])} ({p(t['portfolio']['model'])}) "
            f"| {ok(t['years']['passed'])} | {'PASSED' if t['passed'] else 'FAILED'} | {'run' if 'holdout_checks' in r else 'not scored'} "
            f"| {'promoted' if r['verdict']['promoted'] else 'not promoted'} |"
        )
    text = "\n".join(lines) + "\n"
    out = m.models_dir(home, "ml_v2-summary.md").parent / "ml_v2-summary.md"
    out.write_text(text)
    m.emit(stage="summary", path=str(out))
    return text


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m lab.model_v2")
    ap.add_argument("stage", choices=["summary"])
    ap.add_argument("--home", required=True)
    a = ap.parse_args(argv)
    summary(Path(a.home))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
