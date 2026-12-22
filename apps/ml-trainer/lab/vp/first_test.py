"""The first test of the volume-profile levels study (spec v1.3, §10; amendments B2, B4, C1-C5, K4).

    python -m lab.vp first-test --dir <minute folder> --out <report folder> [--rows <folder>] [--workers N]

Reads 2016-2019 only (2020 onward stays sealed). This is the only command that computes outcomes
at real levels on unmodified data. It refuses to run unless the definitions hash, the lab/vp code
and the family match the freeze record (first_test_freeze.json), which was committed, with its
timestamp, before any real-level outcome was read. The freeze record is the trial: a change to
the code or the definitions after it is a new trial (B3), not a fix to this one.

The family is the one the stage 0 verification at the frozen hash decided: K3 failed on its fifth
condition, so K4 applies: Benjamini-Hochberg runs over the 32 tests of the eight fixed level types,
and VWAP's four tests against its TWAP control are computed the same way and reported
descriptively, outside BH.

Beside each test the report shows real minus mirror and real minus random separately (amendment
D, §8; real minus TWAP for VWAP) and the same tests at seed 1 of the shuffled levels (C4). Every
event with an outcome, real and placebo, is written as one row, and the per-session sums array is
saved, both with their sha256 (§9 step 6, §12), so every figure can be recomputed from the rows.
"""

from __future__ import annotations

import hashlib
import json
import math
import time
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np

from . import verify as V
from .definitions import BEHAVIOURS, DEFINITIONS, FIRST_TEST_FROM, FIRST_TEST_TO, HORIZONS, LEVEL_TYPES, VERSION, definitions_hash
from .events import name_day_events
from .pipeline import build_levels, day_events, pack, real_levels
from . import stats as S  # as a module: pytest collects *_test.py files, and must find no test_ names here
from .store import Daily, manifests, read_day, regular

FREEZE = Path(__file__).with_name("first_test_freeze.json")
ROWS_DIR = Path.home() / "Downloads" / "ml_store" / "vp-first-test"  # not cloud-synced (owner, 2026-12-22)
SHUFFLED_SEED = 1
ROW_COLUMNS = ("symbol", "day", "level_type", "kind", "side", "behaviour", "approach_minute", "class_minute", "entry_minute", "u", "outcome_30", "outcome_60", "paired_out", "near_fixed")
FROZEN = Path(__file__).with_name("frozen.json")
T = DEFINITIONS["test"]


def load_freeze(path: Path = FREEZE) -> dict[str, Any]:
    return json.loads(path.read_text())


def check_freeze(freeze: dict[str, Any]) -> list[str]:
    """Reasons the first test may not run under this freeze record (empty: it may run)."""
    why = []
    frozen = json.loads(FROZEN.read_text())["sha256"]
    if definitions_hash() != frozen:
        why.append("definitions differ from frozen.json")
    if freeze.get("definitions_sha256") != definitions_hash():
        why.append("definitions differ from the freeze record")
    if freeze.get("version") != VERSION:
        why.append("version differs from the freeze record")
    code = V.code_identity()
    if freeze.get("lab_vp_code_sha256") != code["sha256"]:
        why.append("lab/vp code differs from the freeze record")
    if code["uncommitted_changes"] != "no":
        why.append("lab/vp has uncommitted changes")
    fam = freeze.get("family", {})
    if sorted(fam.get("level_types", [])) != sorted(family_types(fam.get("name", ""))):
        why.append("family in the freeze record is not one the definitions allow")
    if (freeze.get("sessions") or {}) != {"from": FIRST_TEST_FROM, "to": FIRST_TEST_TO}:
        why.append("sessions differ from the first test's years")
    return why


def family_types(name: str) -> tuple[str, ...]:
    """K3 accepted: all nine level types (36 tests); K4: the eight fixed types (32 tests)."""
    if name == "K3":
        return LEVEL_TYPES
    if name == "K4":
        return tuple(t for t in LEVEL_TYPES if t != "vwap")
    return ()


def _session(args: tuple[Any, int]) -> dict[str, Any]:
    d, t = args
    tab = V._W["tab"]
    rows = np.flatnonzero(np.asarray(tab["day"]) == t)
    bars = read_day(d)
    packed: list[tuple] = []
    out_rows: list[tuple] = []
    notes: Counter = Counter()
    for i in rows:
        s = str(tab["symbol"][i])
        evs, why = name_day_events(real_levels(tab, int(i)), regular(bars[s], d.close_minute))
        if why:
            notes[why] += 1
        packed.extend(pack(int(i), e) for e in evs)
        out_rows.extend(event_row(e) for e in evs if any(math.isfinite(o) for o in e.outcome))
    shuffled, n = day_events(tab, rows, bars, d.close_minute, "control", seed=SHUFFLED_SEED, rows_by_symbol=V._W["by_symbol"])
    notes.update({f"shuffled seed {SHUFFLED_SEED}: {k}": v for k, v in n.items()})
    return {"t": t, "sums": S.day_sums(packed), "shuffled": S.day_sums(shuffled), "events": V.event_counts(packed), "rows": out_rows, "notes": notes}


def event_row(e: Any) -> tuple:
    return (
        e.symbol, e.day, e.level_type, e.kind, e.side, e.behaviour, e.approach_minute, e.class_minute, e.entry_minute,
        e.u, e.outcome[0], e.outcome[1], e.kind.endswith("_paired_out"), bool(e.near_fixed),
    )


def write_rows(rows: list[tuple], sums: np.ndarray, days: list[str], folder: Path) -> dict[str, Any]:
    """Every event with an outcome as one Parquet row, the per-session sums, and SHA256SUMS."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    folder.mkdir(parents=True, exist_ok=True)
    cols = list(zip(*rows)) if rows else [[] for _ in ROW_COLUMNS]
    table = pa.table({c: list(v) for c, v in zip(ROW_COLUMNS, cols)})
    pq.write_table(table, folder / "events.parquet")
    np.save(folder / "sums.npy", sums, allow_pickle=False)
    (folder / "sums_days.json").write_text(json.dumps({"days": days, "axes": ["session", "test (type x behaviour x horizon)", "kind (real, mirror, random, twap)", "stat (n, sum of outcome in u, sum of outcome as a fraction)"]}) + "\n")
    files = {}
    for name in ("events.parquet", "sums.npy", "sums_days.json"):
        files[name] = hashlib.sha256((folder / name).read_bytes()).hexdigest()
    (folder / "SHA256SUMS").write_text("".join(f"{h}  {n}\n" for n, h in files.items()))
    return {"folder": str(folder), "event_rows": len(rows), "sha256": files}


def first_test(folder: str, out_dir: str, daily: Daily | None, workers: int = 4, freeze: dict[str, Any] | None = None, log=print, rows_dir: str | Path | None = None) -> dict[str, Any]:
    freeze = load_freeze() if freeze is None else freeze
    why = check_freeze(freeze)
    if why:
        raise SystemExit("first test refused: " + "; ".join(why))
    family = family_types(freeze["family"]["name"])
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
    np.save(work / "lookahead.npy", np.zeros(0, dtype=np.int64))
    log(f"pass 1 done: {arrays['symbol'].size} judged member-days, {time.time() - started:.0f}s")
    n_tests = len(LEVEL_TYPES) * len(BEHAVIOURS) * len(HORIZONS)
    sums = np.zeros((len(days), n_tests, S.N_KINDS, 3))
    shuffled = np.zeros_like(sums)
    rows: list[tuple] = []
    events: Counter = Counter()
    notes: Counter = Counter()
    with ProcessPoolExecutor(max_workers=workers, initializer=V._init, initargs=(str(work),)) as pool:
        for k, r in enumerate(pool.map(_session, [(d, t) for t, d in enumerate(days)], chunksize=4)):
            sums[r["t"]] = r["sums"]
            shuffled[r["t"]] = r["shuffled"]
            rows.extend(r["rows"])
            events.update({(days[r["t"]].day[:4], *x): v for x, v in r["events"].items()})
            notes.update(r["notes"])
            if (k + 1) % 100 == 0:
                log(f"pass 2: {k + 1}/{len(days)} sessions, {time.time() - started:.0f}s")
    year = np.array([int(d.day[:4]) for d in days])
    tests = S.run_tests(sums, year, family)
    tests_shuffled = S.run_tests(shuffled, year, family)
    by_year, by_arm = {}, {}
    for x in tests:
        k = S.test_index(LEVEL_TYPES.index(x.level_type), BEHAVIOURS.index(x.behaviour), HORIZONS.index(x.horizon))
        name = f"{x.level_type} {x.behaviour} {x.horizon}"
        by_year[name] = per_year(sums[:, k], year)
        by_arm[name] = {
            arm: dict(zip(("diff_u", "se_u", "n_real", "n_placebo"), S.clustered_diff(sums[:, k, 0, :2], sums[:, k, ki, :2])))
            for ki, arm in ((1, "mirror"), (2, "random"), (3, "twap"))
            if sums[:, k, ki, 0].sum() > 0 or (arm == "twap") == (x.level_type == "vwap")
        }
    saved = write_rows(rows, sums, [d.day for d in days], Path(rows_dir) if rows_dir else ROWS_DIR)
    log(f"rows: {saved['event_rows']} events with an outcome in {saved['folder']}")
    every = V.event_tables(events, Counter())["all_years"]
    comparable = {key: V.rates(v) for key, v in every.items()}
    report = {
        "study": VERSION,
        "definitions_sha256": definitions_hash(),
        "code": V.code_identity(),
        "freeze": freeze,
        "family": {"name": freeze["family"]["name"], "level_types": list(family), "tests_in_bh": sum(x.in_family for x in tests)},
        "sessions": {"from": days[0].day, "to": days[-1].day, "count": len(days)},
        "member_days": {y: {"judged": p1.judged.get(y, 0)} | {r: p1.unpriced.get((y, r), 0) for r in sorted({r for _, r in p1.unpriced})} for y in sorted(set(p1.judged) | {y for y, _ in p1.unpriced})},
        "daily_guards": daily is not None,
        "tests": [x.__dict__ | {"economic": x.economic, "passed": x.passed} for x in tests],
        "by_year": by_year,
        "by_arm": by_arm,
        "shuffled_seed": SHUFFLED_SEED,
        "tests_shuffled": [x.__dict__ | {"economic": x.economic, "passed": x.passed} for x in tests_shuffled],
        "rows": saved,
        "events": every,
        "comparability": comparable,
        "limitations": {"short_opening": V.short_open_names(arrays), "notes": LIMITATIONS},
        "notes": dict(sorted(notes.items())),
        "seconds": round(time.time() - started),
    }
    out = Path(out_dir)
    (out / "first_test.json").write_text(json.dumps(V.clean(report), indent=1) + "\n")
    (out / "first_test.md").write_text(markdown(report))
    return report


LIMITATIONS = [
    "Short openings: about 8% of judged name-days have fewer than 12 bars from 09:30 to 09:45; TWAP and VWAP use the bars that exist (accepted by the owner as a limitation, 2026-12-22).",
    "Stage 0 steps 4 and 5 ran with the 36-test family, because K4 was decided in the same verification run; BH over 36 is slightly stricter than over 32, and no seed came near the allowed 3.",
]


def per_year(x: np.ndarray, year: np.ndarray) -> dict[str, dict[str, float | int | None]]:
    """One test's real and pooled placebo means (u), their difference and the net real mean, by year."""
    out = {}
    for y in np.unique(year):
        on = year == y
        r, p = x[on, 0].sum(0), x[on, 1:].sum(axis=(0, 1))
        rm = r[1] / r[0] if r[0] else None
        pm = p[1] / p[0] if p[0] else None
        out[str(int(y))] = {
            "n_real": int(r[0]), "n_placebo": int(p[0]), "real_u": rm, "placebo_u": pm,
            "diff_u": (rm - pm) if rm is not None and pm is not None else None,
            "real_net": (r[2] / r[0] - 2 * S.COST) if r[0] else None,
        }
    return out


def markdown(r: dict[str, Any]) -> str:
    f = lambda v, p=3: "" if v is None or (isinstance(v, float) and not math.isfinite(v)) else f"{v:.{p}g}"  # noqa: E731
    pct = lambda x: "" if x is None else f"{100 * x:.1f}%"  # noqa: E731
    fr = r["freeze"]
    L = [
        f"# Volume-profile levels, first test ({r['study']})",
        "",
        f"Definitions sha256 `{r['definitions_sha256']}`; lab/vp code sha256 `{r['code']['sha256']}` (commit `{r['code']['git_commit']}`, uncommitted changes: {r['code']['uncommitted_changes']}).",
        f"Freeze record: frozen at {fr['frozen_at']} with code commit `{fr['lab_vp_commit']}`, before any real-level outcome was read. Sessions {r['sessions']['from']} to {r['sessions']['to']} ({r['sessions']['count']}). Daily guards {'on' if r['daily_guards'] else 'OFF'}. Run time {r['seconds']} s.",
        f"Family: {r['family']['name']}, Benjamini-Hochberg at q = {T['bh_q']} over {r['family']['tests_in_bh']} tests. Tests outside the family are reported descriptively.",
        "",
        "## Member-days (C5, the unpriced line)",
        "",
    ]
    md = r["member_days"]
    cols = list(next(iter(md.values()))) if md else []
    L += ["| year | " + " | ".join(cols) + " |", "|---" * (len(cols) + 1) + "|"]
    L += [f"| {y} | " + " | ".join(str(v.get(c, 0)) for c in cols) + " |" for y, v in md.items()]
    L += [
        "",
        "## Tests",
        "",
        "A test passes when it is BH-significant, its difference (real minus pooled placebo, in u) is above zero, the real mean after 5 bps a side is above zero with the lower end of its date-clustered 95% interval above zero, and the difference and the net mean are both positive in at least 3 of the 4 years.",
        "",
        "Real minus mirror and real minus random (real minus TWAP for VWAP) are shown beside the pooled difference (amendment D), with their date-clustered SEs. The same test at seed 1 of the shuffled levels (C4: each session judged against the levels of a different session of the same name) is in the last three columns.",
        "",
        "| level | behaviour | h | in BH | real n | placebo n | diff (u) | se | p | BH | net 5 bps | lower 95% | net 2 bps | years | pass | vs mirror (se) | vs random (se) | vs TWAP (se) | shuffled diff (se) | shuffled p | shuffled pass |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    arm = lambda name, a: "" if a not in r["by_arm"][name] else f"{f(r['by_arm'][name][a]['diff_u'])} ({f(r['by_arm'][name][a]['se_u'])})"  # noqa: E731
    for x, z in zip(r["tests"], r["tests_shuffled"]):
        name = f"{x['level_type']} {x['behaviour']} {x['horizon']}"
        L.append(f"| {x['level_type']} | {x['behaviour']} | {x['horizon']} | {'yes' if x['in_family'] else 'no (descriptive)'} | {x['n_real']} | {x['n_placebo']} | {f(x['diff_u'])} | {f(x['se_u'])} | {f(x['p'])} | {x['bh']} | {f(x['real_net'])} | {f(x['real_net_lower'])} | {f(x['real_net_low'])} | {x['years_ok']}/{x['years']} | {x['passed']} | {arm(name, 'mirror')} | {arm(name, 'random')} | {arm(name, 'twap')} | {f(z['diff_u'])} ({f(z['se_u'])}) | {f(z['p'])} | {z['passed']} |")
    passed = [x for x in r["tests"] if x["passed"]]
    L += ["", f"Tests passed: {len(passed)} of {r['family']['tests_in_bh']}" + (": " + ", ".join(f"{x['level_type']} {x['behaviour']} {x['horizon']}m" for x in passed) if passed else ".")]
    sp = [x for x in r["tests_shuffled"] if x["passed"]]
    L += [f"Shuffled levels, seed {r['shuffled_seed']}: {len(sp)} of {r['family']['tests_in_bh']} pass" + (": " + ", ".join(f"{x['level_type']} {x['behaviour']} {x['horizon']}m" for x in sp) if sp else ".")]
    rw = r["rows"]
    L += ["", f"Event rows: {rw['event_rows']} events with an outcome (real and placebo) in `{rw['folder']}`: " + ", ".join(f"{n} sha256 `{h}`" for n, h in rw["sha256"].items()) + "."]
    L += ["", "## Arms beside each level type (M1: approach rate of eligible, behaviour shares of approached; counts in the json)", "", "| level arm | eligible | approach rate | rejection share | acceptance share |", "|---|---|---|---|---|"]
    L += [f"| {k} | {r['events'][k]['eligible']} | {pct(v['approach_rate'])} | {pct(v['rejection_share'])} | {pct(v['acceptance_share'])} |" for k, v in r["comparability"].items()]
    L += ["", "## By year (u; net as a fraction after 5 bps a side)", "", "| test | year | real n | placebo n | real | placebo | diff | net |", "|---|---|---|---|---|---|---|---|"]
    for name, ys in r["by_year"].items():
        L += [f"| {name} | {y} | {v['n_real']} | {v['n_placebo']} | {f(v['real_u'])} | {f(v['placebo_u'])} | {f(v['diff_u'])} | {f(v['real_net'])} |" for y, v in ys.items()]
    L += ["", "## Limitations", ""] + [f"- {x}" for x in r["limitations"]["notes"]]
    L += ["", "## Notes", ""] + [f"- {k}: {v}" for k, v in r["notes"].items()]
    return "\n".join(L) + "\n"


__all__ = ["first_test", "check_freeze", "load_freeze", "family_types"]
