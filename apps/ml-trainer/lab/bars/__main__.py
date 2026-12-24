"""``python -m lab.bars status|compare`` (N819).

    python -m lab.bars status
    python -m lab.bars compare [--symbols AAPL,KO] [--from 2016-01-04] [--to 2026-12-23] [--out report.json]

``status`` prints where each reader takes its bars from (the switch) and the seal rules.
``compare`` reads lab.bar (DATABASE_URL, the companion's research database) and the market store
(its own address and Keychain password, or TM_MARKET_STORE_DSN) for the same instruments and
days, and reports per instrument what differs and which factor change explains it. It changes
nothing in either database and works whatever the switch says.
"""

from __future__ import annotations

import argparse
import json
import os
import sys

from . import SEAL_FROM, MarketStoreSource, lab_refs, load_settings
from .compare import format_report, lab_ids_for, run_compare
from .settings import store_conninfo, store_rounding
from .sources import ny_today


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.bars")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    c = sub.add_parser("compare")
    c.add_argument("--symbols", help="comma-separated; default every instrument in lab.bar")
    c.add_argument("--from", dest="start", default="2016-01-04")
    c.add_argument("--to", dest="end", default=None, help="default: today in New York")
    c.add_argument("--out", help="write the full report as JSON here")
    a = p.parse_args(argv)
    settings = load_settings()
    if a.cmd == "status":
        print(f"settings file: {settings.path} ({'present' if settings.path and settings.path.is_file() else 'absent: defaults'})")
        print(f"research readers (model_v2 and meta sims, the VP study): {settings.bar_source}")
        print(f"outlook runs and their research (lake, context closes): {settings.outlook_bar_source}")
        print(f"seal: train, validate, research and evaluate read days before {SEAL_FROM}; "
              "evaluate reads the holdout with the series' opened holdout only; live (outlook) needs outlook_bar_source = market_store")
        return 0
    import psycopg  # noqa: PLC0415

    info = store_conninfo(settings)
    store_conn = psycopg.connect(info, autocommit=True) if isinstance(info, str) else psycopg.connect(autocommit=True, **info)
    store_conn.execute("set default_transaction_read_only = on")
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as lab_conn, store_conn:
        lab_conn.execute("set default_transaction_read_only = on")
        ids = lab_ids_for(lab_conn, a.symbols.split(",") if a.symbols else None)
        if not ids:
            print("No such instruments in the lab", file=sys.stderr)
            return 1
        store = MarketStoreSource(store_conn, store_rounding())
        result = run_compare(lab_conn, store, lab_refs(lab_conn, ids), a.start, a.end or ny_today())
    print(format_report(result))
    if a.out:
        with open(a.out, "w") as f:
            json.dump(result, f, indent=1, default=str)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
