"""Track B S1: re-run the §3.4 tie-out on stored days, from their Parquet, no fetch.

Used once the tie-out rule changes (the TXSE rule, Yong 2026-12-04): every
day whose manifest says tie_failed is checked again against its stored bar,
and its manifest updated in place. Days already ok are left alone.
"""

from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
import sys

import pyarrow.parquet as pq

from trackb.ingest_day import tie_out


def retie(data: str) -> list[dict]:
    changed = []
    for path in sorted(glob.glob(os.path.join(data, "*.manifest.json"))):
        with open(path) as f:
            m = json.load(f)
        if m.get("status") != "tie_failed" or m.get("problems"):
            continue
        t = pq.read_table(
            path.replace(".manifest.json", ".trades.parquet"), columns=["c", "s", "x"]
        )
        r = tie_out(
            t.column("c").to_pylist(),
            t.column("s").to_pylist(),
            t.column("x").to_pylist(),
            m.get("bar"),
        )
        m["tie_rule"] = r["rule"]
        m["txse"] = r["txse"]
        if r["rule"]:
            m["status"] = "ok"
            m["by_condition"] = None
            m["retied_at"] = dt.datetime.now(dt.timezone.utc).isoformat()
        with open(path, "w") as f:
            json.dump(m, f, indent=2)
        changed.append(
            {
                "day": m["day"],
                "status": m["status"],
                "rule": r["rule"],
                "residual": m.get("residual"),
                "txse": r["txse"],
            }
        )
    return changed


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", required=True)
    ap.add_argument("--symbol", required=True)
    a = ap.parse_args(argv)
    for row in retie(os.path.join(a.home, "data", a.symbol)):
        print(json.dumps(row))
    return 0


if __name__ == "__main__":
    sys.exit(main())
