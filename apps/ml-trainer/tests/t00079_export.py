"""SF3: a one-date export of a scan's stored cross-sectional values (ADR 0130 Phase 2, N441).

Run on the Local Companion, against its own store, where the scan ran:

    python -m tests.t00079_export --url "$STORE_URL" --scan 9f15c647 [--date YYYY-MM-DD]

It reads the scan's config, picks the verified pattern whose rule has the most
cross atoms (or `--rank`), and for one holdout date (by default the one with the
most occurrences of that pattern) writes, for every member of the scan:
the stored float32 value of each cross factor in the rule, whether it was a
member that day, and the miner's own top/bottom answer (`build_atoms`,
unchanged). Plus that day's occurrences. The domain test runs the strategy
builder's standings pass on the same values and must answer the same.

Nothing is written to the database. Output: packages/domain/src/patterns/t00079-cross.fixture.json
"""

from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path
from typing import Any

import numpy as np
import psycopg

from miner.atoms import build_atoms
from miner.membership import member_mask
from miner.run import ScanConfig, load_grid

OUT = Path(__file__).resolve().parents[3] / "packages/domain/src/patterns/t00079-cross.fixture.json"


def export(conn: psycopg.Connection, scan: str, rank: int | None = None, day: str | None = None) -> dict[str, Any]:
    """The one-date export for the scan whose id starts with `scan`. Reads only."""
    with conn.cursor() as cur:
        cur.execute("select id::text, config, effective from pattern_scan where id::text like %s", (scan + "%",))
        rows = cur.fetchall()
        if len(rows) != 1:
            raise SystemExit(f"{len(rows)} scans match {scan}")
        scan_id, raw, effective = rows[0]
        cfg = ScanConfig.parse(raw)
        cur.execute("select id::text, rank, rule, status from pattern where scan_id = %s order by rank", (scan_id,))
        patterns = cur.fetchall()
        if rank is not None:
            chosen = next(p for p in patterns if p[1] == rank)
        else:
            verified = [p for p in patterns if p[3] == "verified"] or patterns
            chosen = max(verified, key=lambda p: sum(1 for a in p[2] if a["mode"] == "cross"))
        pid, prank, rule, _ = chosen
        factors = sorted({a["factor"] for a in rule if a["mode"] == "cross"})
        if not factors:
            raise SystemExit("The pattern has no cross atoms")
        cur.execute(
            "select as_of::text, instrument_id::text from pattern_occurrence where pattern_id = %s "
            "and \"window\" = 'holdout' order by as_of, instrument_id",
            (pid,),
        )
        occ = cur.fetchall()
    conn.commit()
    day = day or (Counter(d for d, _ in occ).most_common(1)[0][0] if occ else None)
    if day is None:
        raise SystemExit("No holdout occurrences; pass --date")
    grid = load_grid(conn, cfg.member_ids, factors, day, day)
    if grid.days != [day]:
        raise SystemExit(f"No factor snapshot on {day}")
    member = member_mask(grid.days, grid.inst, cfg.member_periods)
    atoms = {a.key: m for a, m in build_atoms(grid.factors, {f: ["cross"] for f in factors}, member)}

    def f32(v: np.float32) -> float | None:
        return None if np.isnan(v) else float(v)

    return {
        "_source": "apps/ml-trainer/tests/t00079_export.py on the companion's store; miner/atoms.py unchanged",
        "scan": scan_id,
        "pattern": {"id": pid, "rank": prank, "rule": rule},
        "holdoutStart": (effective or {}).get("holdoutStart"),
        "date": day,
        "members": grid.inst,
        "member": None if member is None else [bool(x) for x in member[0]],
        "factors": {
            f: {
                "values": [f32(v) for v in grid.factors[f][0]],
                "top": [int(i) for i in np.flatnonzero(atoms[f"{f}|cross|top"][0])],
                "bottom": [int(i) for i in np.flatnonzero(atoms[f"{f}|cross|bottom"][0])],
            }
            for f in factors
        },
        "occurrences": [iid for d, iid in occ if d == day],
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--scan", required=True, help="scan id or its prefix")
    ap.add_argument("--rank", type=int, help="pattern rank in the scan (default: verified, most cross atoms)")
    ap.add_argument("--date", help="holdout date (default: the one with most occurrences)")
    ap.add_argument("--out", default=str(OUT))
    args = ap.parse_args()
    with psycopg.connect(args.url, autocommit=False) as conn:
        out = export(conn, args.scan, args.rank, args.date)
    Path(args.out).write_text(json.dumps(out, separators=(",", ":")) + "\n")
    known = {f: sum(v is not None for v in x["values"]) for f, x in out["factors"].items()}
    summary = {"wrote": args.out, "date": out["date"], "members": len(out["members"]), "known": known,
               "occurrences": len(out["occurrences"]), "rule": out["pattern"]["rule"]}
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
