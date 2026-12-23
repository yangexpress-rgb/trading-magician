"""Stage 0 verification, §9 steps 1 to 5 (spec v1.1, amendments D2, D3, E1).

    python -m lab.vp verify --dir <minute folder> --out <report folder> [--workers N] [--seeds 20]

Reads 2016-2019 only. Prints and writes no outcome statistic at real levels on unmodified data:
step 1 compares two profile builds, step 3 compares judgements before and after noise, step 4
(I1) reports only the increment a +0.3u plant adds to the VAL-rejection difference and the pass
flags with a +2.0u plant, step 5 reports the shuffled control (levels from a different session of
the same name), and the coverage section counts member-days.
"""

from __future__ import annotations

import json
import math
import os
import time
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np

import hashlib
import subprocess

from .definitions import DEFINITIONS, HORIZONS, LEVEL_TYPES, VERSION, definitions_hash
from .pipeline import BEHAV, KINDS, SHORT_OPEN_BARS, STEP3_SAMPLE, build_levels, day_events, key_hash, plant_events, step1_summary
from .stats import N_KINDS, clustered_diff, day_sums, run_tests, test_index
from .store import Day, Daily, manifests, read_day

PLANT_SMALL, PLANT_LARGE = 0.3, 2.0  # I1
PLANT_TOLERANCE_U = 0.02
PLANT_TYPE = "val"
STEP5_MAX_SEEDS = 3  # I2: seeds with any BH-significant test with a positive difference

_W: dict[str, Any] = {}


def _init(work: str) -> None:
    tab = {k: np.load(Path(work) / f"{k}.npy", mmap_mode="r", allow_pickle=False) for k in ("symbol", "day", "u", "prior_close", "fixed", "prominence", "path", "twap")}
    tab["days"] = np.load(Path(work) / "days.npy")
    _W["tab"] = tab
    by_symbol: dict[str, list[int]] = {}
    for i, s in enumerate(tab["symbol"]):
        by_symbol.setdefault(str(s), []).append(i)
    _W["by_symbol"] = {s: np.array(v) for s, v in by_symbol.items()}
    _W["lookahead"] = set(np.load(Path(work) / "lookahead.npy").tolist())


def _session(args: tuple[Day, int, list[int]]) -> dict[str, Any]:
    d, t, seeds = args
    tab = _W["tab"]
    rows = np.flatnonzero(np.asarray(tab["day"]) == t)
    bars = read_day(d)
    out: dict[str, Any] = {"t": t, "notes": Counter()}
    pl, n = plant_events(tab, rows, bars, d.close_minute, (PLANT_SMALL, PLANT_LARGE))
    out["plant"] = {k: day_sums(v) for k, v in pl.items()}
    # placebos placed and skipped (G) at real levels: counts only, no outcomes
    # (a TWAP on a paired-out name-day counts as a TWAP placed, K2b; real VWAP rows are not placebos)
    out["placebos"] = Counter(
        (LEVEL_TYPES[r[1]], KINDS[r[2]].removesuffix("_paired_out"), "skipped" if BEHAV[r[3]] == "skipped" else "placed")
        for r in pl["unplanted"] if KINDS[r[2]] not in ("real", "real_paired_out")
    )
    # event counts at real and placebo levels (spec v1 §12): counts only, no outcome values
    out["events"] = event_counts(pl["unplanted"])
    out["notes"].update({f"planted: {k}": v for k, v in n.items()})
    look = np.array([i for i in rows if int(i) in _W["lookahead"]], dtype=np.int64)
    _, n = day_events(tab, look, bars, d.close_minute, "lookahead")
    out["notes"].update({f"lookahead: {k}": v for k, v in n.items()})
    out["control"] = []
    for seed in seeds:
        ev, n = day_events(tab, rows, bars, d.close_minute, "control", seed=seed, rows_by_symbol=_W["by_symbol"])
        out["control"].append(day_sums(ev))
        if seed == seeds[0]:
            out["notes"].update({f"control seed {seed}: {k}": v for k, v in n.items()})
            kinds = Counter((LEVEL_TYPES[r[1]], KINDS[r[2]], BEHAV[r[3]]) for r in ev)
            out["control_counts"] = kinds
    return out


def verify(folder: str, out_dir: str, daily: Daily | None, workers: int = 4, seeds: int = 20, log=print) -> dict[str, Any]:
    started = time.time()
    days = manifests(folder)
    if not days:
        raise SystemExit(f"No stored sessions in {folder}")
    work = Path(out_dir) / "work"
    work.mkdir(parents=True, exist_ok=True)
    log(f"pass 1: {len(days)} sessions {days[0].day}..{days[-1].day}")
    p1 = build_levels([(d.day, d.close_minute, (lambda d=d: read_day(d))) for d in days], daily)
    arrays = p1.table.arrays()
    for k, v in arrays.items():
        np.save(work / f"{k}.npy", v, allow_pickle=False)
    n_rows = arrays["symbol"].size
    order = sorted(range(n_rows), key=lambda i: key_hash(arrays["symbol"][i], arrays["day"][i], "step3a"))
    np.save(work / "lookahead.npy", np.array(order[:STEP3_SAMPLE], dtype=np.int64))
    log(f"pass 1 done: {n_rows} judged member-days, {time.time() - started:.0f}s")

    seed_list = list(range(1, seeds + 1))
    T = len(days)
    plant = {k: np.zeros((T, len(LEVEL_TYPES) * 4, N_KINDS, 3)) for k in ("unplanted", f"{PLANT_SMALL}", f"{PLANT_LARGE}")}
    control = np.zeros((seeds, T, len(LEVEL_TYPES) * 4, N_KINDS, 3))
    notes: Counter = Counter()
    control_counts: Counter = Counter()
    placebos: Counter = Counter()  # (year, type, kind, placed|skipped) at real levels
    events: Counter = Counter()  # (year, type, kind, count name) at real levels and their placebos
    jobs = [(d, t, seed_list) for t, d in enumerate(days)]
    with ProcessPoolExecutor(max_workers=workers, initializer=_init, initargs=(str(work),)) as pool:
        for k, r in enumerate(pool.map(_session, jobs, chunksize=4)):
            for name, v in r["plant"].items():
                plant[name][r["t"]] = v
            for s, c in enumerate(r["control"]):
                control[s, r["t"]] = c
            notes.update(r["notes"])
            control_counts.update(r.get("control_counts", {}))
            placebos.update({(days[r["t"]].day[:4], *k): v for k, v in r["placebos"].items()})
            events.update({(days[r["t"]].day[:4], *k): v for k, v in r["events"].items()})
            if (k + 1) % 50 == 0:
                log(f"pass 2: {k + 1}/{T} sessions, {time.time() - started:.0f}s")
    year = np.array([int(d.day[:4]) for d in days])

    # step 4 (I1): the small plant's increment on the VAL-rejection difference, the large plant's flags
    vi = LEVEL_TYPES.index(PLANT_TYPE)
    recovery = []
    for hi, h in enumerate(HORIZONS):
        k = test_index(vi, 0, hi)

        def diff(S: np.ndarray) -> float:
            return clustered_diff(S[:, k, 0, :2], S[:, k, 1:, :2].sum(axis=1))[0]

        def mean(S: np.ndarray, real: bool) -> float:
            x = S[:, k, 0, :2] if real else S[:, k, 1:, :2].sum(axis=1)
            return float(x[:, 1].sum() / x[:, 0].sum()) if x[:, 0].sum() else math.nan

        small, base = plant[f"{PLANT_SMALL}"], plant["unplanted"]
        inc = diff(small) - diff(base)
        # where the increment comes from: the real arm's own shift, and what the plant does to
        # placebo events on the same name-days (both are differences between copies, not outcomes)
        recovery.append({
            "horizon": h, "increment_u": inc, "pass": abs(inc - PLANT_SMALL) <= PLANT_TOLERANCE_U,
            "real_arm_increment_u": mean(small, True) - mean(base, True),
            "placebo_arm_increment_u": mean(small, False) - mean(base, False),
        })
    large = run_tests(plant[f"{PLANT_LARGE}"], year)
    flags = [
        {"horizon": x.horizon, "bh": x.bh, "difference_above_zero": x.diff_u > 0, "economic": x.economic, "years": f"{x.years_ok} of {x.years}", "pass": x.passed}
        for x in large if x.level_type == PLANT_TYPE and x.behaviour == "rejection"
    ]
    step4 = {
        "planted_name_days": notes.get("planted: planted name-days", 0),
        "recovery": {"plant_u": PLANT_SMALL, "tolerance_u": PLANT_TOLERANCE_U, "cells": recovery, "pass": all(c["pass"] for c in recovery)},
        "flags": {"plant_u": PLANT_LARGE, "cells": flags, "pass": all(c["pass"] for c in flags)},
        "not_reported": "every other figure of the planted and unplanted runs (they hold real-level outcomes)",
    }
    step4["pass"] = step4["recovery"]["pass"] and step4["flags"]["pass"]

    # step 5 (I2): seeds with any BH-significant test with a positive difference
    per_seed = []
    for s in range(seeds):
        ts = run_tests(control[s], year)
        ps = [x.p for x in ts if math.isfinite(x.p)]
        hits = [x for x in ts if x.bh and x.diff_u > 0]
        per_seed.append({"seed": seed_list[s], "bh_positive": len(hits), "full_passes": sum(x.passed for x in ts), "smallest_p": min(ps) if ps else None, "which": [f"{x.level_type} {x.behaviour} {x.horizon}m" for x in hits]})
        if s == 0:
            seed1 = [x.__dict__ | {"economic": x.economic, "passed": x.passed} for x in ts]
    flagged = sum(1 for r in per_seed if r["bh_positive"] > 0)
    step5 = {"seeds": seeds, "seeds_with_bh_positive": flagged, "allowed": STEP5_MAX_SEEDS, "pass": flagged <= STEP5_MAX_SEEDS, "per_seed": per_seed, "seed_1_tests": seed1, "seed_1_event_counts": {" ".join(k): v for k, v in sorted(control_counts.items())}}

    look = {k.split(": ", 1)[1]: v for k, v in notes.items() if k.startswith("lookahead: ")}
    step3 = {
        "a_noise_after_judging_minute": look | {"pass": look.get("rows checked", 0) > 0 and look.get("rows changed", 0) == 0 and look.get("entry minute changed", 0) == 0},
        "b_noise_in_current_session": p1.step3b | {"pass": p1.step3b["checked"] > 0 and p1.step3b["levels_changed"] == 0 and p1.step3b["u_changed"] == 0},
    }
    years = sorted({y for y, _ in p1.unpriced} | set(p1.judged))
    reasons = sorted({r for _, r in p1.unpriced})
    report = {
        "study": VERSION,
        "definitions_sha256": definitions_hash(),
        "code": code_identity(),
        "sessions": {"from": days[0].day, "to": days[-1].day, "count": len(days)},
        "member_days": {y: {"judged": p1.judged.get(y, 0)} | {r: p1.unpriced.get((y, r), 0) for r in reasons} for y in years},
        "daily_guards": daily is not None,
        "placebos_at_real_levels": placebo_counts(placebos),
        "events_at_real_levels": event_tables(events, placebos),
        "vwap_test_days": vwap_test_days(events, p1.judged, p1.short_open),
        "limitations": {"short_opening": short_open_names(arrays)},
        "step1": step1_summary(p1.step1) | {"rows": p1.step1},
        "step2": "run separately: python -m lab.vp precheck",
        "step3": step3,
        "step4": step4,
        "step5": step5,
        "notes": dict(sorted((k, v) for k, v in notes.items() if not k.startswith("lookahead: "))),
        "seconds": round(time.time() - started),
    }
    out = Path(out_dir)
    (out / "verification.json").write_text(json.dumps(clean(report), indent=1) + "\n")
    (out / "verification.md").write_text(markdown(report))
    return report


EVENT_COUNTS = ("eligible", "approached", "rejection", "acceptance", "unresolved", "outcome_30", "outcome_60", "rejection_outcome_60", "acceptance_outcome_60")


def kinds_for(t: str) -> tuple[str, ...]:
    """The arms a level type has: VWAP's only control is the running TWAP (K1)."""
    return ("real", "twap") if t == "vwap" else ("real", "mirror", "random")


def rows_for(t: str) -> tuple[str, ...]:
    """The arms plus, for VWAP, its rows on paired-out name-days (K2b: kept and counted, never tested)."""
    return kinds_for(t) + (("real_paired_out", "twap_paired_out") if t == "vwap" else ())


def vwap_test_days(c: Counter, judged: Counter, short_open: Counter) -> dict[str, Any]:
    """K2b/K2c: VWAP-eligible name-days (a real VWAP row, on a test day or paired out), how many are
    VWAP test days, paired-out rows by year, and name-days with fewer than 12 bars from 09:30 to 09:45."""
    years = sorted(set(judged) | {k[0] for k in c})
    by_year = {}
    for y in years:
        test = c.get((y, "vwap", "real", "eligible"), 0)
        out = c.get((y, "vwap", "real_paired_out", "eligible"), 0)
        by_year[y] = {
            "vwap_eligible": test + out, "vwap_test_days": test, "real_vwap_paired_out": out,
            "twap_paired_out": c.get((y, "vwap", "twap_paired_out", "eligible"), 0),
            "judged": judged.get(y, 0), "fewer_than_12_bars_0930_0945": short_open.get(y, 0),
        }
    total = {k: sum(v[k] for v in by_year.values()) for k in next(iter(by_year.values()), {})}
    return {"all_years": total, "by_year": by_year}


def event_counts(rows: list[tuple]) -> Counter:
    """(type, kind, count) from packed rows: counts only."""
    c: Counter = Counter()
    for _, ti, ki, bi, _, o30, o60, _, near, *_ in rows:
        b = BEHAV[bi]
        if b == "skipped":
            continue
        key = (LEVEL_TYPES[ti], KINDS[ki])
        c[key + ("eligible",)] += 1
        if LEVEL_TYPES[ti] == "vwap":
            c[key + ("near_fixed_level",)] += int(near)  # K2a final: within 0.5u of a fixed level at 09:45
        if b != "none":
            c[key + ("approached",)] += 1
        if b in ("rejection", "acceptance", "unresolved"):
            c[key + (b,)] += 1
        c[key + ("outcome_30",)] += int(math.isfinite(o30))
        c[key + ("outcome_60",)] += int(math.isfinite(o60))
        if b in ("rejection", "acceptance"):
            c[key + (f"{b}_outcome_60",)] += int(math.isfinite(o60))
    return c


def rates(v: dict[str, int]) -> dict[str, float | None]:
    a = v["approached"]
    return {
        "approach_rate": a / v["eligible"] if v["eligible"] else None,
        "rejection_share": v["rejection"] / a if a else None,
        "acceptance_share": v["acceptance"] / a if a else None,
    }


def event_tables(c: Counter, placebos: Counter) -> dict[str, Any]:
    """Event counts per level type and arm, all years and by year; each type's control mix; the
    arms' approach rates and behaviour shares (M1); and the K3 check of VWAP's TWAP control."""
    years = sorted({k[0] for k in c})
    every = {f"{t} {k}": {n: sum(v for (y, tt, kk, nn), v in c.items() if (tt, kk, nn) == (t, k, n)) for n in EVENT_COUNTS} for t in LEVEL_TYPES for k in rows_for(t)}
    by_year = {y: {f"{t} {k}": {n: c.get((y, t, k, n), 0) for n in EVENT_COUNTS} for t in LEVEL_TYPES for k in rows_for(t)} for y in years}
    mix = {}
    for t in LEVEL_TYPES:
        # control events = placebo events with an outcome (rejections and acceptances), at 30 minutes
        arms = kinds_for(t)[1:]
        n = {k: every[f"{t} {k}"]["outcome_30"] for k in arms}
        total = sum(n.values())
        placed = sum(v for (_, tt, kk, w), v in placebos.items() if tt == t and kk == "mirror" and w == "placed")
        skipped = sum(v for (_, tt, kk, w), v in placebos.items() if tt == t and kk == "mirror" and w == "skipped")
        mix[t] = {f"{k}_share": (n[k] / total if total else None) for k in arms} | {"mirrors_mostly_skipped": skipped > placed}
    comparable = {k: rates(v) for k, v in every.items()}
    K = DEFINITIONS["test"]["k3"]
    real, twap = comparable["vwap real"], comparable["vwap twap"]
    tw = every["vwap twap"]

    def within(a: float | None, b: float | None, points: float) -> bool:
        return a is not None and b is not None and abs(a - b) * 100 <= points

    k3 = {
        "approach_rate": {"real": real["approach_rate"], "twap": twap["approach_rate"], "ok": within(real["approach_rate"], twap["approach_rate"], K["approach_points"])},
        "rejection_share": {"real": real["rejection_share"], "twap": twap["rejection_share"], "ok": within(real["rejection_share"], twap["rejection_share"], K["share_points"])},
        "acceptance_share": {"real": real["acceptance_share"], "twap": twap["acceptance_share"], "ok": within(real["acceptance_share"], twap["acceptance_share"], K["share_points"])},
        "twap_events_with_outcome": {"rejection": tw["rejection_outcome_60"], "acceptance": tw["acceptance_outcome_60"], "ok": min(tw["rejection_outcome_60"], tw["acceptance_outcome_60"]) >= K["min_events_per_behaviour"]},
    }
    nf = {k: (c_near(c, k) / every[f"vwap {k}"]["eligible"] if every[f"vwap {k}"]["eligible"] else None) for k in ("real", "twap")}
    k3["near_fixed_level_share"] = {"real": nf["real"], "twap": nf["twap"], "ok": within(nf["real"], nf["twap"], K["near_fixed_share_points"])}
    k3["accepted"] = all(v["ok"] for v in k3.values())
    k3["family"] = "36 tests with VWAP (K3)" if k3["accepted"] else "32 tests without VWAP (K4)"
    return {"all_years": every, "by_year": by_year, "control_mix": mix, "comparability": comparable, "k3": k3}


def c_near(c: Counter, kind: str) -> int:
    return sum(v for (y, t, k, n), v in c.items() if (t, k, n) == ("vwap", kind, "near_fixed_level"))


def short_open_names(a: dict[str, np.ndarray], need: int = SHORT_OPEN_BARS, share: float = 0.8) -> dict[str, Any]:
    """A limitation, not a rule: judged name-days with fewer than `need` bars from 09:30 to 09:45, the
    fewest symbols that hold `share` of them, and how those names compare on price and trading."""
    ok = a["open_bars"] >= 0
    short = ok & (a["open_bars"] < need)
    sym = a["symbol"]
    names, counts = np.unique(sym[short], return_counts=True)
    order = np.argsort(-counts, kind="stable")
    cum = np.cumsum(counts[order])
    total = int(short.sum())
    k = int(np.searchsorted(cum, share * total) + 1) if total else 0
    top = set(names[order[:k]].tolist())
    in_top = ok & np.isin(sym, list(top))

    def med(x: np.ndarray, on: np.ndarray) -> float | None:
        return float(np.nanmedian(x[on])) if on.any() else None

    def describe(on: np.ndarray) -> dict[str, Any]:
        return {"name_days": int(on.sum()), "symbols": int(np.unique(sym[on]).size), "median_prior_close": med(a["prior_close"], on), "median_bars_per_session": med(a["rth_bars"], on), "median_dollar_volume": med(a["dollar_volume"], on), "median_bars_0930_0945": med(a["open_bars"], on)}

    pc_all = a["prior_close"][ok]
    dv_all = a["dollar_volume"][ok]
    top_rows = []
    for j in order[: min(k, 25)]:
        s = names[j]
        on = ok & (sym == s)
        top_rows.append({"symbol": str(s), "short_days": int(counts[j]), "judged_days": int(on.sum()), "median_prior_close": med(a["prior_close"], on), "median_dollar_volume": med(a["dollar_volume"], on), "median_bars_per_session": med(a["rth_bars"], on),
                         "price_percentile": float((pc_all < np.nanmedian(a["prior_close"][on])).mean() * 100), "dollar_volume_percentile": float((dv_all < np.nanmedian(a["dollar_volume"][on])).mean() * 100)})
    return {"short_name_days": total, "judged_name_days": int(ok.sum()), "symbols_with_short_days": int(names.size), "symbols_for_80pct": k, "share": share,
            "those_symbols": describe(in_top), "other_symbols": describe(ok & ~in_top), "all": describe(ok), "top": top_rows}


def placebo_counts(c: Counter) -> dict[str, Any]:
    """Placebos placed and skipped (G, K2) at real levels, by level type and kind, all years and by year."""
    years = sorted({k[0] for k in c})
    cols = [f"{kind} {what}" for kind in ("mirror", "random", "twap") for what in ("placed", "skipped")]
    by_type = {t: {h: sum(v for (y, tt, kk, ww), v in c.items() if tt == t and f"{kk} {ww}" == h) for h in cols} for t in LEVEL_TYPES}
    by_year = {y: {h: sum(v for (yy, _, kk, ww), v in c.items() if yy == y and f"{kk} {ww}" == h) for h in cols} for y in years}
    return {"by_level_type": by_type, "by_year": by_year}


def code_identity() -> dict[str, str | None]:
    """sha256 over lab/vp's Python files and the git commit that last changed them (J)."""
    here = Path(__file__).parent
    h = hashlib.sha256()
    for f in sorted(here.glob("*.py")):
        h.update(f.name.encode() + b"\0" + f.read_bytes() + b"\0")
    try:
        commit = subprocess.run(["git", "log", "-1", "--format=%H", "--", str(here)], capture_output=True, text=True, cwd=here, timeout=10).stdout.strip() or None
        dirty = subprocess.run(["git", "status", "--porcelain", "--", str(here)], capture_output=True, text=True, cwd=here, timeout=10).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        commit, dirty = None, ""
    return {"sha256": h.hexdigest(), "git_commit": commit, "uncommitted_changes": "yes" if dirty else "no"}


def clean(x: object) -> object:
    if isinstance(x, float):
        return x if math.isfinite(x) else None
    if isinstance(x, dict):
        return {str(k): clean(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [clean(v) for v in x]
    if hasattr(x, "item"):
        return clean(x.item())
    return x


def markdown(r: dict[str, Any]) -> str:
    yes = lambda b: "pass" if b else "FAIL"  # noqa: E731
    L = [
        f"# Volume-profile levels, stage 0 verification ({r['study']})",
        "",
        f"Definitions sha256 `{r['definitions_sha256']}`; code sha256 `{r['code']['sha256']}` at commit `{r['code']['git_commit']}` (uncommitted changes: {r['code']['uncommitted_changes']}). Sessions {r['sessions']['from']} to {r['sessions']['to']} ({r['sessions']['count']}). Daily guards {'on' if r['daily_guards'] else 'OFF'}. Run time {r['seconds']} s.",
        "No outcome statistic at real levels on unmodified data appears here (amendment E1).",
        "",
        "## Member-days (unpriced line)",
        "",
    ]
    years = list(r["member_days"])
    cols = list(next(iter(r["member_days"].values())))
    L += ["| year | " + " | ".join(cols) + " |", "|---" * (len(cols) + 1) + "|"]
    L += [f"| {y} | " + " | ".join(str(r["member_days"][y][c]) for c in cols) + " |" for y in years]
    pc = r["placebos_at_real_levels"]
    heads = list(next(iter(pc["by_level_type"].values())))
    L += ["", "## Placebos at real levels (G: skipped when within 0.5u of a real level, or no random draw fits; counted before the eligibility check; counts only)", "", "| | " + " | ".join(heads) + " |", "|---" * (len(heads) + 1) + "|"]
    L += [f"| {t} | " + " | ".join(str(v[h]) for h in heads) + " |" for t, v in pc["by_level_type"].items()]
    L += [f"| {y} | " + " | ".join(str(v[h]) for h in heads) + " |" for y, v in pc["by_year"].items()]
    ev = r["events_at_real_levels"]
    names = list(EVENT_COUNTS)
    L += ["", "## Events at real and placebo levels (counts only, no outcome values)", "", "All years:", "", "| level kind | " + " | ".join(names) + " |", "|---" * (len(names) + 1) + "|"]
    L += [f"| {k} | " + " | ".join(str(v[n]) for n in names) + " |" for k, v in ev["all_years"].items()]
    for y, rows in ev["by_year"].items():
        L += ["", f"{y}:", "", "| level kind | " + " | ".join(names) + " |", "|---" * (len(names) + 1) + "|"]
        L += [f"| {k} | " + " | ".join(str(v[n]) for n in names) + " |" for k, v in rows.items()]
    vt = r["vwap_test_days"]
    vcols = list(vt["all_years"])
    L += ["", "## VWAP test days (K2b, K2c; counts only)", "",
          "A name-day enters the VWAP tests only when TWAP and VWAP are at least 0.5u apart at 09:45; on other name-days both rows are kept, marked paired out, and left out of the tests. K3 below reads test days only. TWAP is the mean over the bars that exist (a missing minute is not filled).", "",
          "| year | " + " | ".join(vcols) + " |", "|---" * (len(vcols) + 1) + "|"]
    L += [f"| {y} | " + " | ".join(str(v[k]) for k in vcols) + " |" for y, v in vt["by_year"].items()]
    L += ["| all | " + " | ".join(str(vt["all_years"][k]) for k in vcols) + " |"]
    L += ["", "Control mix (placebo events with an outcome at 30 minutes, by arm):", "", "| level | from mirrors | from randoms | from TWAP |", "|---|---|---|---|"]
    pct = lambda x: "" if x is None else f"{100 * x:.1f}%"  # noqa: E731
    L += [f"| {t} | {pct(v.get('mirror_share'))} | {pct(v.get('random_share'))} | {pct(v.get('twap_share'))} |" for t, v in ev["control_mix"].items()]
    for t, v in ev["control_mix"].items():
        if t != "vwap" and v["mirrors_mostly_skipped"] and (v.get("random_share") or 0) > 0.5:
            L.append(f"\n{t}'s mirrors are mostly skipped (G): {t}'s control rests mainly on the random placebo ({pct(v['random_share'])} of its control events).")
    L += ["", "Comparability of the arms (M1; approach rate of eligible, behaviour shares of approached):", "", "| level arm | approach rate | rejection share | acceptance share |", "|---|---|---|---|"]
    L += [f"| {k} | {pct(v['approach_rate'])} | {pct(v['rejection_share'])} | {pct(v['acceptance_share'])} |" for k, v in ev["comparability"].items()]
    k3 = ev["k3"]
    L += ["", f"### K3, VWAP's TWAP control, on VWAP test days: {'accepted, 36 tests' if k3['accepted'] else 'NOT accepted, K4 applies (32 tests, no further redesign)'}", "",
          f"- Approach rate: real {pct(k3['approach_rate']['real'])}, TWAP {pct(k3['approach_rate']['twap'])} (within 10 points: {k3['approach_rate']['ok']})",
          f"- Rejection share: real {pct(k3['rejection_share']['real'])}, TWAP {pct(k3['rejection_share']['twap'])} (within 5 points: {k3['rejection_share']['ok']})",
          f"- Acceptance share: real {pct(k3['acceptance_share']['real'])}, TWAP {pct(k3['acceptance_share']['twap'])} (within 5 points: {k3['acceptance_share']['ok']})",
          f"- TWAP events with an outcome at 60 minutes: rejection {k3['twap_events_with_outcome']['rejection']}, acceptance {k3['twap_events_with_outcome']['acceptance']} (each at least 5,000: {k3['twap_events_with_outcome']['ok']})",
          f"- Eligible rows within 0.5u of a fixed level at 09:45: real {pct(k3['near_fixed_level_share']['real'])}, TWAP {pct(k3['near_fixed_level_share']['twap'])} (within 5 points: {k3['near_fixed_level_share']['ok']})",
          f"- Family: {k3['family']}"]
    so = r["limitations"]["short_opening"]
    money = lambda x: "" if x is None else f"${x:,.0f}"  # noqa: E731
    num = lambda x: "" if x is None else f"{x:,.0f}"  # noqa: E731
    L += ["", "## Limitations (reported, no rule change)", "",
          f"Short openings: {so['short_name_days']} of {so['judged_name_days']} judged name-days have fewer than 12 bars from 09:30 to 09:45 (TWAP and VWAP use the bars that exist). {so['symbols_for_80pct']} of {so['symbols_with_short_days']} symbols hold {100 * so['share']:.0f}% of them.", "",
          "| group | name-days | symbols | median prior close | median bars per session | median dollar volume | median bars 09:30-09:44 |", "|---|---|---|---|---|---|---|"]
    for g in ("those_symbols", "other_symbols", "all"):
        v = so[g]
        L.append(f"| {g.replace('_', ' ')} | {v['name_days']} | {v['symbols']} | {money(v['median_prior_close'])} | {num(v['median_bars_per_session'])} | {money(v['median_dollar_volume'])} | {num(v['median_bars_0930_0945'])} |")
    L += ["", "Largest (up to 25; percentiles against all judged name-days):", "", "| symbol | short days | judged days | median prior close | price pct | median dollar volume | dollar volume pct | median bars per session |", "|---|---|---|---|---|---|---|---|"]
    L += [f"| {x['symbol']} | {x['short_days']} | {x['judged_days']} | {money(x['median_prior_close'])} | {x['price_percentile']:.0f} | {money(x['median_dollar_volume'])} | {x['dollar_volume_percentile']:.0f} | {num(x['median_bars_per_session'])} |" for x in so["top"]]
    s1 = r["step1"]
    L += ["", f"## Step 1, second profile build: {yes(s1['pass'])}", "", f"{s1['within_one_bin']} of {s1['sampled']} name-days within one bin on POC, VAL and VAH. Bins apart (worst of three): {s1['bins_apart']}."]
    L += ["", "## Step 2, pre-check replication", "", r["step2"]]
    a, b = r["step3"]["a_noise_after_judging_minute"], r["step3"]["b_noise_in_current_session"]
    L += ["", f"## Step 3, look-ahead: {yes(a['pass'] and b['pass'])}", "",
          f"a. Noise after each row's judging minute: {a.get('rows checked', 0)} rows checked, {a.get('rows changed', 0)} changed, {a.get('entry minute changed', 0)} entry minutes changed.",
          f"b. Noise in the current session's regular bars: {b['checked']} name-days, fixed levels changed {b['levels_changed']}, u changed {b['u_changed']}, VWAP path changed {b['vwap_changed']} (expected: VWAP moves, nothing else)."]
    s4 = r["step4"]
    rec, fl = s4["recovery"], s4["flags"]
    L += ["", f"## Step 4, planted drift at VAL rejections: {yes(s4['pass'])}", "", f"{s4['planted_name_days']} name-days with a real VAL rejection planted. Not reported: {s4['not_reported']}.", "",
          f"Recovery (+{rec['plant_u']}u, tolerance {rec['tolerance_u']}u): " + "; ".join(f"{c['horizon']}m increment {c['increment_u']:.4f}u {yes(c['pass'])}" for c in rec["cells"]) + ".", "",
          "Where the increment comes from (differences between the planted and unplanted copies): " + "; ".join(f"{c['horizon']}m real arm +{c['real_arm_increment_u']:.4f}u, placebo arm {c['placebo_arm_increment_u']:+.4f}u" for c in rec["cells"]) + ". The real arm gains 0.3u x prior close / entry price; the placebo arm moves when the shift lands inside a placebo event's holding period on the same name-day.", "",
          f"Flags (+{fl['plant_u']}u):", "", "| horizon | BH | above zero | economic | years | pass |", "|---|---|---|---|---|---|"]
    L += [f"| {c['horizon']}m | {c['bh']} | {c['difference_above_zero']} | {c['economic']} | {c['years']} | {c['pass']} |" for c in fl["cells"]]
    s5 = r["step5"]
    L += ["", f"## Step 5, shuffled control: {yes(s5['pass'])}", "", f"{s5['seeds_with_bh_positive']} of {s5['seeds']} seeds with any BH-significant test with a positive difference (allowed {s5['allowed']}).", "", "| seed | BH positive | full passes | smallest p | which |", "|---|---|---|---|---|"]
    L += [f"| {x['seed']} | {x['bh_positive']} | {x['full_passes']} | {x['smallest_p']:.3g} | {', '.join(x['which'])} |" if x["smallest_p"] is not None else f"| {x['seed']} | 0 | 0 | none | |" for x in s5["per_seed"]]
    L += ["", "Seed 1, the 36 tests at shuffled levels (outcomes in u; net as a fraction after 5 bps a side, 2 bps beside):", "", "| level | behaviour | h | real n | mirror n | random n | twap n | diff (u) | se | p | net 5 bps | lower 95% | net 2 bps | years | pass |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    f = lambda v, p=3: "" if v is None or (isinstance(v, float) and not math.isfinite(v)) else f"{v:.{p}g}"  # noqa: E731
    for x in s5["seed_1_tests"]:
        L.append(f"| {x['level_type']} | {x['behaviour']} | {x['horizon']} | {x['n_real']} | {x['n_mirror']} | {x['n_random']} | {x['n_twap']} | {f(x['diff_u'])} | {f(x['se_u'])} | {f(x['p'])} | {f(x['real_net'])} | {f(x['real_net_lower'])} | {f(x['real_net_low'])} | {x['years_ok']}/{x['years']} | {x['passed']} |")
    L += ["", "## Notes", ""] + [f"- {k}: {v}" for k, v in r["notes"].items()]
    return "\n".join(L) + "\n"


def default_workers() -> int:
    return max(1, (os.cpu_count() or 2) - 1)
