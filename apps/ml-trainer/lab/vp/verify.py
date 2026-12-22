"""Stage 0 verification, §9 steps 1 to 5 (spec v1.1, amendments D2, D3, E1).

    python -m lab.vp verify --dir <minute folder> --out <report folder> [--workers N] [--seeds 20]

Reads 2016-2019 only. Prints and writes no outcome statistic at real levels on unmodified data:
step 1 compares two profile builds, step 3 compares judgements before and after noise, step 4
reports pass flags of the planted cells only, step 5 reports the shuffled control (levels from a
different session of the same name), and the coverage section counts member-days.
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

from .definitions import BEHAVIOURS, DEFINITIONS, HORIZONS, LEVEL_TYPES, VERSION, definitions_hash
from .pipeline import STEP3_SAMPLE, build_levels, day_events, key_hash, step1_summary
from .stats import day_sums, run_tests
from .store import Day, Daily, manifests, read_day

PLANT_U = 0.3
PLANT_TYPE = "val"
STEP5_MAX_SEEDS_WITH_PASS = 3

_W: dict[str, Any] = {}


def _init(work: str) -> None:
    tab = {k: np.load(Path(work) / f"{k}.npy", mmap_mode="r", allow_pickle=False) for k in ("symbol", "day", "u", "prior_close", "fixed", "prominence", "path")}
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
    ev, n = day_events(tab, rows, bars, d.close_minute, "planted", drift_u=PLANT_U)
    out["planted"] = day_sums(ev)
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
            kinds = Counter((LEVEL_TYPES[r[1]], ("real", "mirror", "random")[r[2]], ("rejection", "acceptance", "unresolved", "none")[r[3]]) for r in ev)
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
    planted = np.zeros((T, len(LEVEL_TYPES) * 4, 3, 3))
    control = np.zeros((seeds, T, len(LEVEL_TYPES) * 4, 3, 3))
    notes: Counter = Counter()
    control_counts: Counter = Counter()
    jobs = [(d, t, seed_list) for t, d in enumerate(days)]
    with ProcessPoolExecutor(max_workers=workers, initializer=_init, initargs=(str(work),)) as pool:
        for k, r in enumerate(pool.map(_session, jobs, chunksize=4)):
            planted[r["t"]] = r["planted"]
            for s, c in enumerate(r["control"]):
                control[s, r["t"]] = c
            notes.update(r["notes"])
            control_counts.update(r.get("control_counts", {}))
            if (k + 1) % 50 == 0:
                log(f"pass 2: {k + 1}/{T} sessions, {time.time() - started:.0f}s")
    year = np.array([int(d.day[:4]) for d in days])

    # step 4: planted cells' pass flags only
    p_tests = run_tests(planted, year)
    step4 = {
        "drift_u": PLANT_U,
        "planted_name_days": notes.get("planted: planted name-days", 0),
        "cells": [
            {"level_type": x.level_type, "behaviour": x.behaviour, "horizon": x.horizon, "bh": x.bh, "difference_above_zero": x.diff_u > 0, "economic": x.real_net > 0, "years": f"{x.years_ok} of {x.years}", "pass": x.passed}
            for x in p_tests if x.level_type == PLANT_TYPE and x.behaviour == "rejection"
        ],
        "other_cells": "not reported (they hold real-level outcomes)",
    }
    step4["pass"] = all(c["pass"] for c in step4["cells"])

    # step 5: shuffled control, every seed
    per_seed = []
    for s in range(seeds):
        ts = run_tests(control[s], year)
        ps = [x.p for x in ts if math.isfinite(x.p)]
        per_seed.append({"seed": seed_list[s], "tests_passed": sum(x.passed for x in ts), "bh_significant": sum(x.bh for x in ts), "smallest_p": min(ps) if ps else None, "passed": [f"{x.level_type} {x.behaviour} {x.horizon}m" for x in ts if x.passed]})
        if s == 0:
            seed1 = [x.__dict__ | {"passed": x.passed} for x in ts]
    with_pass = sum(1 for r in per_seed if r["tests_passed"] > 0)
    step5 = {"seeds": seeds, "seeds_with_any_pass": with_pass, "allowed": STEP5_MAX_SEEDS_WITH_PASS, "pass": with_pass <= STEP5_MAX_SEEDS_WITH_PASS, "per_seed": per_seed, "seed_1_tests": seed1, "seed_1_event_counts": {" ".join(k): v for k, v in sorted(control_counts.items())}}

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
        "sessions": {"from": days[0].day, "to": days[-1].day, "count": len(days)},
        "member_days": {y: {"judged": p1.judged.get(y, 0)} | {r: p1.unpriced.get((y, r), 0) for r in reasons} for y in years},
        "daily_guards": daily is not None,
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
        f"Definitions sha256 `{r['definitions_sha256']}`. Sessions {r['sessions']['from']} to {r['sessions']['to']} ({r['sessions']['count']}). Daily guards {'on' if r['daily_guards'] else 'OFF'}. Run time {r['seconds']} s.",
        "No outcome statistic at real levels on unmodified data appears here (amendment E1).",
        "",
        "## Member-days (unpriced line)",
        "",
    ]
    years = list(r["member_days"])
    cols = list(next(iter(r["member_days"].values())))
    L += ["| year | " + " | ".join(cols) + " |", "|---" * (len(cols) + 1) + "|"]
    L += [f"| {y} | " + " | ".join(str(r["member_days"][y][c]) for c in cols) + " |" for y in years]
    s1 = r["step1"]
    L += ["", f"## Step 1, second profile build: {yes(s1['pass'])}", "", f"{s1['within_one_bin']} of {s1['sampled']} name-days within one bin on POC, VAL and VAH. Bins apart (worst of three): {s1['bins_apart']}."]
    L += ["", "## Step 2, pre-check replication", "", r["step2"]]
    a, b = r["step3"]["a_noise_after_judging_minute"], r["step3"]["b_noise_in_current_session"]
    L += ["", f"## Step 3, look-ahead: {yes(a['pass'] and b['pass'])}", "",
          f"a. Noise after each row's judging minute: {a.get('rows checked', 0)} rows checked, {a.get('rows changed', 0)} changed, {a.get('entry minute changed', 0)} entry minutes changed.",
          f"b. Noise in the current session's regular bars: {b['checked']} name-days, fixed levels changed {b['levels_changed']}, u changed {b['u_changed']}, VWAP path changed {b['vwap_changed']} (expected: VWAP moves, nothing else)."]
    s4 = r["step4"]
    L += ["", f"## Step 4, planted drift (+{s4['drift_u']}u after entry at VAL rejections): {yes(s4['pass'])}", "", f"{s4['planted_name_days']} planted name-days. Flags only; {s4['other_cells']}.", "", "| cell | BH | above zero | economic | years | pass |", "|---|---|---|---|---|---|"]
    L += [f"| {c['level_type']} {c['behaviour']} {c['horizon']}m | {c['bh']} | {c['difference_above_zero']} | {c['economic']} | {c['years']} | {c['pass']} |" for c in s4["cells"]]
    s5 = r["step5"]
    L += ["", f"## Step 5, shuffled control: {yes(s5['pass'])}", "", f"{s5['seeds_with_any_pass']} of {s5['seeds']} seeds with any test passing (allowed {s5['allowed']}).", "", "| seed | passed | BH significant | smallest p | which |", "|---|---|---|---|---|"]
    L += [f"| {x['seed']} | {x['tests_passed']} | {x['bh_significant']} | {x['smallest_p']:.3g} | {', '.join(x['passed'])} |" if x["smallest_p"] is not None else f"| {x['seed']} | 0 | 0 | none | |" for x in s5["per_seed"]]
    L += ["", "Seed 1, the 36 tests at shuffled levels (outcomes in u; net as a fraction after 5 bps a side, 2 bps beside):", "", "| level | behaviour | h | real n | mirror n | random n | diff (u) | se | p | net 5 bps | net 2 bps | years | pass |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    f = lambda v, p=3: "" if v is None or (isinstance(v, float) and not math.isfinite(v)) else f"{v:.{p}g}"  # noqa: E731
    for x in s5["seed_1_tests"]:
        L.append(f"| {x['level_type']} | {x['behaviour']} | {x['horizon']} | {x['n_real']} | {x['n_mirror']} | {x['n_random']} | {f(x['diff_u'])} | {f(x['se_u'])} | {f(x['p'])} | {f(x['real_net'])} | {f(x['real_net_low'])} | {x['years_ok']}/{x['years']} | {x['passed']} |")
    L += ["", "## Notes", ""] + [f"- {k}: {v}" for k, v in r["notes"].items()]
    return "\n".join(L) + "\n"


def default_workers() -> int:
    return max(1, (os.cpu_count() or 2) - 1)
