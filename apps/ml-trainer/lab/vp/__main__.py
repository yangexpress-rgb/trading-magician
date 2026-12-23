"""Stage 0 of the volume-profile levels study.

    python -m lab.vp hash
    python -m lab.vp verify --dir <minute folder> --out <report folder> [--workers N] [--seeds 20]
    python -m lab.vp precheck --dir <minute folder> [--names AMD,ORCL,ACN,...] --out <report folder>
    python -m lab.vp first-test --dir <minute folder> --out <report folder> [--rows <folder>] [--workers N]

`verify` reads membership and daily bars for the guards from DATABASE_URL when it is set (the
companion's local store); without it the guards are off and the report says so. `first-test` is
the only command that reports outcomes at real levels; it refuses to run unless the definitions,
the lab/vp code and the family match first_test_freeze.json.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

from .definitions import VERSION, definitions_hash

FROZEN = Path(__file__).with_name("frozen.json")


def main() -> None:
    p = argparse.ArgumentParser(prog="python -m lab.vp")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("hash")
    v = sub.add_parser("verify")
    v.add_argument("--dir", required=True)
    v.add_argument("--out", required=True)
    v.add_argument("--workers", type=int)
    v.add_argument("--seeds", type=int, default=20)
    c = sub.add_parser("precheck")
    c.add_argument("--dir", required=True)
    c.add_argument("--names", help="the note's names; default: 30 largest members at 2019-12-31 + AMD, ORCL, ACN (needs DATABASE_URL)")
    c.add_argument("--out", required=True)
    ft = sub.add_parser("first-test")
    ft.add_argument("--dir", required=True)
    ft.add_argument("--out", required=True)
    ft.add_argument("--rows", help="event rows and sums; default ~/Downloads/ml_store/vp-first-test (not cloud-synced)")
    ft.add_argument("--workers", type=int)
    a = p.parse_args()
    if a.cmd == "hash":
        frozen = json.loads(FROZEN.read_text())
        print(json.dumps({"version": VERSION, "sha256": definitions_hash(), "frozen": frozen["sha256"], "same": frozen["sha256"] == definitions_hash()}))
        return
    if definitions_hash() != json.loads(FROZEN.read_text())["sha256"]:
        raise SystemExit("definitions differ from frozen.json: a change is a new version and a new trial (B3)")
    if a.cmd == "precheck":
        from .precheck import largest_members, precheck

        if a.names:
            names, source = [s.strip() for s in a.names.split(",") if s.strip()], "owner's list"
        else:
            if not os.environ.get("DATABASE_URL"):
                raise SystemExit("--names or DATABASE_URL (for the 30 largest members at 2019-12-31) is needed")
            import psycopg

            with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
                names = largest_members(conn)
            source = "30 largest S&P 500 members at 2019-12-31 by filed shares x raw close, plus AMD, ORCL, ACN"
        print(json.dumps(precheck(a.dir, names, a.out, source), indent=1))
        return
    from .verify import default_workers, verify

    daily = None
    if os.environ.get("DATABASE_URL"):
        import psycopg

        from .store import load_daily

        with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
            daily = load_daily(conn)
    if a.cmd == "first-test":
        from .first_test import first_test

        r = first_test(a.dir, a.out, daily, a.workers or default_workers(), rows_dir=a.rows)
        print(json.dumps({"family": r["family"], "rows": r["rows"], "passed": [f"{x['level_type']} {x['behaviour']} {x['horizon']}" for x in r["tests"] if x["passed"]]}))
        return
    r = verify(a.dir, a.out, daily, a.workers or default_workers(), a.seeds)
    print(json.dumps({k: r[k]["pass"] for k in ("step1", "step4", "step5")} | {"step3": r["step3"]["a_noise_after_judging_minute"]["pass"] and r["step3"]["b_noise_in_current_session"]["pass"]}))


if __name__ == "__main__":
    main()
