"""§9 step 2 with amendment D3: the pre-check note's own method on the same 30 names, over the last
60 sessions of 2019, reported beside the note's figures (no pass threshold).

    python -m lab.vp precheck --dir <minute folder> --names AMD,ORCL,ACN,... --out <folder>

The note's method: 5-minute bars (built here from the 1-minute bars), each bar's volume spread
evenly over 0.05% bins, POC = the largest bin, value area grown to at least 70%; a level counts as
touched when a 5-minute bar of the first two hours (09:30-11:30) reaches it. The note's figures:
VAH 47%, POC 52%, VAL 47%, any 72%; value area width 0.97%; POC to the nearer edge 0.28%.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np

from .events import Bars
from .levels import profile
from .store import manifests, read_day, regular

NOTE = {"vah": 0.47, "poc": 0.52, "val": 0.47, "any": 0.72, "va_width_pct": 0.97, "poc_to_edge_pct": 0.28}
SESSIONS = 60


def five_minute(b: Bars) -> Bars:
    """5-minute bars on the 09:30 grid from regular 1-minute bars."""
    k = (b.minute - 570) // 5
    cuts = np.flatnonzero(np.diff(k)) + 1
    starts, ends = np.concatenate(([0], cuts)), np.concatenate((cuts, [k.size]))
    vol = np.add.reduceat(b.volume, starts)
    return Bars(
        570 + 5 * k[starts], b.open[starts], np.maximum.reduceat(b.high, starts), np.minimum.reduceat(b.low, starts),
        b.close[ends - 1], vol, np.full(starts.size, np.nan),
    )


def precheck(folder: str, names: list[str], out_dir: str | None = None) -> dict:
    days = manifests(folder, "2019-01-01", "2019-12-31")[-(SESSIONS + 1) :]
    if len(days) < SESSIONS + 1:
        raise SystemExit(f"Need {SESSIONS + 1} sessions of 2019, found {len(days)}")
    prior: dict[str, Bars] = {}
    touched = {k: 0 for k in ("vah", "poc", "val", "any")}
    first_touch: list[int] = []
    widths, edges = [], []
    n = 0
    missing: dict[str, int] = {}
    for t, d in enumerate(days):
        bars = read_day(d)
        for s in names:
            b = bars.get(s)
            rth = five_minute(regular(b, d.close_minute)) if b is not None and regular(b, d.close_minute).minute.size else None
            if t > 0:
                p = prior.get(s)
                if rth is None or p is None:
                    missing[s] = missing.get(s, 0) + 1
                else:
                    close = float(p.close[-1])
                    pf = profile(p.high, p.low, p.volume, close)
                    w = rth.minute < 690
                    hi, lo, mm = rth.high[w], rth.low[w], rth.minute[w]
                    hits = {}
                    for k, x in (("vah", pf.vah), ("poc", pf.poc), ("val", pf.val)):
                        on = (lo <= x) & (hi >= x)
                        hits[k] = bool(on.any())
                        if on.any():
                            first_touch.append(int(mm[np.argmax(on)]))
                    for k, v in hits.items():
                        touched[k] += v
                    touched["any"] += any(hits.values())
                    widths.append((pf.vah - pf.val) / close * 100)
                    edges.append(min(pf.vah - pf.poc, pf.poc - pf.val) / close * 100)
                    n += 1
            if rth is not None:
                prior[s] = rth
            else:
                prior.pop(s, None)
    med = int(np.median(first_touch)) if first_touch else None
    report = {
        "names": names,
        "sessions": {"from": days[1].day, "to": days[-1].day, "count": SESSIONS},
        "name_days": n,
        "missing_name_days": missing,
        "touch_rate_first_two_hours": {k: v / n if n else None for k, v in touched.items()},
        "va_width_pct": {"median": float(np.median(widths)) if widths else None, "mean": float(np.mean(widths)) if widths else None},
        "poc_to_nearer_edge_pct": {"median": float(np.median(edges)) if edges else None, "mean": float(np.mean(edges)) if edges else None},
        "median_first_touch": f"{med // 60:02d}:{med % 60:02d}" if med is not None else None,
        "note": NOTE,
    }
    if out_dir:
        Path(out_dir).mkdir(parents=True, exist_ok=True)
        (Path(out_dir) / "precheck.json").write_text(json.dumps(report, indent=1) + "\n")
    return report
