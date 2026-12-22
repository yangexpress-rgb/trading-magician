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

from .definitions import HORIZONS, LEVEL_TYPES, VERSION, definitions_hash
from .pipeline import BEHAV, KINDS, STEP3_SAMPLE, build_levels, day_events, key_hash, plant_events, step1_summary
from .stats import clustered_diff, day_sums, run_tests, test_index
from .store import Day, Daily, manifests, read_day

PLANT_SMALL, PLANT_LARGE = 0.3, 2.0  # I1
PLANT_TOLERANCE_U = 0.02
PLANT_TYPE = "val"
STEP5_MAX_SEEDS = 3  # I2: seeds with any BH-significant test with a positive difference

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
    pl, n = plant_events(tab, rows, bars, d.close_minute, (PLANT_SMALL, PLANT_LARGE))
    out["plant"] = {k: day_sums(v) for k, v in pl.items()}
    # placebos placed and skipped (G) at real levels: counts only, no outcomes
    out["placebos"] = Counter((LEVEL_TYPES[r[1]], KINDS[r[2]], "skipped" if BEHAV[r[3]] == "skipped" else "placed") for r in pl["unplanted"] if r[2] > 0)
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
    plant = {k: np.zeros((T, len(LEVEL_TYPES) * 4, 3, 3)) for k in ("unplanted", f"{PLANT_SMALL}", f"{PLANT_LARGE}")}
    control = np.zeros((seeds, T, len(LEVEL_TYPES) * 4, 3, 3))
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
            return clustered_diff(S[:, k, 0, :2], S[:, k, 1, :2] + S[:, k, 2, :2])[0]

        inc = diff(plant[f"{PLANT_SMALL}"]) - diff(plant["unplanted"])
        recovery.append({"horizon": h, "increment_u": inc, "pass": abs(inc - PLANT_SMALL) <= PLANT_TOLERANCE_U})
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


EVENT_COUNTS = ("eligible", "approached", "rejection", "acceptance", "unresolved", "outcome_30", "outcome_60")


def event_counts(rows: list[tuple]) -> Counter:
    """(type, kind, count) from packed rows: counts only."""
    c: Counter = Counter()
    for _, ti, ki, bi, _, o30, o60, _ in rows:
        b = BEHAV[bi]
        if b == "skipped":
            continue
        key = (LEVEL_TYPES[ti], KINDS[ki])
        c[key + ("eligible",)] += 1
        if b != "none":
            c[key + ("approached",)] += 1
        if b in ("rejection", "acceptance", "unresolved"):
            c[key + (b,)] += 1
        c[key + ("outcome_30",)] += int(math.isfinite(o30))
        c[key + ("outcome_60",)] += int(math.isfinite(o60))
    return c


def event_tables(c: Counter, placebos: Counter) -> dict[str, Any]:
    """Event counts per level type and kind, all years and by year, and each type's control mix."""
    years = sorted({k[0] for k in c})
    every = {f"{t} {k}": {n: sum(v for (y, tt, kk, nn), v in c.items() if (tt, kk, nn) == (t, k, n)) for n in EVENT_COUNTS} for t in LEVEL_TYPES for k in KINDS}
    by_year = {y: {f"{t} {k}": {n: c.get((y, t, k, n), 0) for n in EVENT_COUNTS} for t in LEVEL_TYPES for k in KINDS} for y in years}
    mix = {}
    for t in LEVEL_TYPES:
        # control events = placebo events with an outcome (rejections and acceptances), at 30 minutes
        m, r = every[f"{t} mirror"]["outcome_30"], every[f"{t} random"]["outcome_30"]
        placed = sum(v for (_, tt, kk, w), v in placebos.items() if tt == t and kk == "mirror" and w == "placed")
        skipped = sum(v for (_, tt, kk, w), v in placebos.items() if tt == t and kk == "mirror" and w == "skipped")
        mix[t] = {
            "mirror_share": m / (m + r) if m + r else None,
            "random_share": r / (m + r) if m + r else None,
            "mirrors_mostly_skipped": skipped > placed,
        }
    return {"all_years": every, "by_year": by_year, "control_mix": mix}


def placebo_counts(c: Counter) -> dict[str, Any]:
    """Placebos placed and skipped (G) at real levels, by level type and kind, all years and by year."""
    years = sorted({k[0] for k in c})
    by_type = {
        t: {f"{kind} {what}": sum(v for (y, tt, kk, ww), v in c.items() if tt == t and kk == kind and ww == what) for kind in ("mirror", "random") for what in ("placed", "skipped")}
        for t in LEVEL_TYPES
    }
    by_year = {
        y: {f"{kind} {what}": sum(v for (yy, _, kk, ww), v in c.items() if yy == y and kk == kind and ww == what) for kind in ("mirror", "random") for what in ("placed", "skipped")}
        for y in years
    }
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
    heads = ["mirror placed", "mirror skipped", "random placed", "random skipped"]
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
    L += ["", "Control mix (placebo events with an outcome at 30 minutes, by kind):", "", "| level | from mirrors | from randoms |", "|---|---|---|"]
    pct = lambda x: "" if x is None else f"{100 * x:.0f}%"  # noqa: E731
    L += [f"| {t} | {pct(v['mirror_share'])} | {pct(v['random_share'])} |" for t, v in ev["control_mix"].items()]
    for t, v in ev["control_mix"].items():
        if v["mirrors_mostly_skipped"] and (v["random_share"] or 0) > 0.5:
            L.append(f"\n{t}'s mirrors are mostly skipped (G): {t}'s control rests mainly on the random placebo ({pct(v['random_share'])} of its control events).")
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
          f"Flags (+{fl['plant_u']}u):", "", "| horizon | BH | above zero | economic | years | pass |", "|---|---|---|---|---|---|"]
    L += [f"| {c['horizon']}m | {c['bh']} | {c['difference_above_zero']} | {c['economic']} | {c['years']} | {c['pass']} |" for c in fl["cells"]]
    s5 = r["step5"]
    L += ["", f"## Step 5, shuffled control: {yes(s5['pass'])}", "", f"{s5['seeds_with_bh_positive']} of {s5['seeds']} seeds with any BH-significant test with a positive difference (allowed {s5['allowed']}).", "", "| seed | BH positive | full passes | smallest p | which |", "|---|---|---|---|---|"]
    L += [f"| {x['seed']} | {x['bh_positive']} | {x['full_passes']} | {x['smallest_p']:.3g} | {', '.join(x['which'])} |" if x["smallest_p"] is not None else f"| {x['seed']} | 0 | 0 | none | |" for x in s5["per_seed"]]
    L += ["", "Seed 1, the 36 tests at shuffled levels (outcomes in u; net as a fraction after 5 bps a side, 2 bps beside):", "", "| level | behaviour | h | real n | mirror n | random n | diff (u) | se | p | net 5 bps | lower 95% | net 2 bps | years | pass |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    f = lambda v, p=3: "" if v is None or (isinstance(v, float) and not math.isfinite(v)) else f"{v:.{p}g}"  # noqa: E731
    for x in s5["seed_1_tests"]:
        L.append(f"| {x['level_type']} | {x['behaviour']} | {x['horizon']} | {x['n_real']} | {x['n_mirror']} | {x['n_random']} | {f(x['diff_u'])} | {f(x['se_u'])} | {f(x['p'])} | {f(x['real_net'])} | {f(x['real_net_lower'])} | {f(x['real_net_low'])} | {x['years_ok']}/{x['years']} | {x['passed']} |")
    L += ["", "## Notes", ""] + [f"- {k}: {v}" for k, v in r["notes"].items()]
    return "\n".join(L) + "\n"


def default_workers() -> int:
    return max(1, (os.cpu_count() or 2) - 1)
