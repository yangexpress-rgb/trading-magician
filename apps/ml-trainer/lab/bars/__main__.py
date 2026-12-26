"""``python -m lab.bars status|compare|switch`` (N819, N866).

    python -m lab.bars status
    python -m lab.bars compare [--symbols AAPL,KO] [--from 2016-01-04] [--to 2026-12-23] [--out report.json]
    python -m lab.bars switch store [--accept-opens 2021-10-25:41] [--out report.json]
    python -m lab.bars switch lab

``status`` prints where each reader takes its bars from (the switch) and the seal rules.
``compare`` reads lab.bar (DATABASE_URL, the companion's research database) and the market store
(its own address and Keychain password, or TM_MARKET_STORE_DSN) for the same instruments and
days, and reports per instrument what differs and which factor change explains it. It changes
nothing in either database and works whatever the switch says.
``switch store`` moves the research readers to the store: it first compares every instrument they
read, and leaves them where they are unless each one has the same days with exactly the same opens
and closes on both sides. ``--accept-opens DAY:N`` lets opens differ on that one day in at most N
instruments (the owner's exception, each one is listed). ``switch lab`` moves them back. The outlook runs' switch is never changed.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import date

from . import LAB_FROM, SEAL_FROM, MarketStoreSource, lab_refs, load_settings
from .compare import accepted_opens, format_report, lab_ids_for, research_ids, run_compare, switch_blockers
from .settings import store_conninfo, store_rounding, write_bar_source
from .sources import ny_today


def _accept(text: str) -> tuple[str, int]:
    day, _, count = text.partition(":")
    return date.fromisoformat(day).isoformat(), int(count)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.bars")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    c = sub.add_parser("compare")
    c.add_argument("--symbols", help="comma-separated; default every instrument in lab.bar")
    c.add_argument("--from", dest="start", default=LAB_FROM)
    c.add_argument("--to", dest="end", default=None, help="default: today in New York")
    c.add_argument("--out", help="write the full report as JSON here")
    w = sub.add_parser("switch")
    w.add_argument("to", choices=["store", "lab"])
    w.add_argument("--accept-opens", dest="accept", type=_accept, default=None, metavar="DAY:N",
                   help="let opens differ on this one day in at most N instruments")
    w.add_argument("--out", help="write the comparison as JSON here")
    a = p.parse_args(argv)
    settings = load_settings()
    if a.cmd == "status":
        print(f"settings file: {settings.path} ({'present' if settings.path and settings.path.is_file() else 'absent: defaults'})")
        print(f"research readers (model_v2 and meta sims, the VP study): {settings.bar_source}")
        print(f"outlook runs and their research (lake, context closes): {settings.outlook_bar_source}")
        print(f"seal: train, validate, research and evaluate read days before {SEAL_FROM}; "
              "evaluate reads the holdout with the series' opened holdout only; live (outlook) needs outlook_bar_source = market_store")
        return 0
    if a.cmd == "switch" and a.to == "lab":
        write_bar_source(settings, "lab")
        print("The research readers read lab.bar.")
        return 0
    import psycopg  # noqa: PLC0415

    info = store_conninfo(settings)
    store_conn = psycopg.connect(info, autocommit=True) if isinstance(info, str) else psycopg.connect(autocommit=True, **info)
    store_conn.execute("set default_transaction_read_only = on")
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as lab_conn, store_conn:
        lab_conn.execute("set default_transaction_read_only = on")
        store = MarketStoreSource(store_conn, store_rounding())
        if a.cmd == "switch":
            result = run_compare(lab_conn, store, lab_refs(lab_conn, research_ids(lab_conn)), LAB_FROM, ny_today())
        else:
            ids = lab_ids_for(lab_conn, a.symbols.split(",") if a.symbols else None)
            if not ids:
                print("No such instruments in the lab", file=sys.stderr)
                return 1
            result = run_compare(lab_conn, store, lab_refs(lab_conn, ids), a.start, a.end or ny_today())
    if a.out:
        with open(a.out, "w") as f:
            json.dump(result, f, indent=1, default=str)
    if a.cmd == "compare":
        print(format_report(result))
        return 0
    blockers = switch_blockers(result, a.accept)
    if a.accept:
        names = accepted_opens(result, a.accept[0])
        print(f"Opens that differ on {a.accept[0]} only ({len(names)}, at most {a.accept[1]} accepted): {', '.join(names) or 'none'}")
    print(f"{result['instruments']} instruments, {result['days_common']} days on both sides (store version {result['store_version']}, "
          f"data through {result['store_data_through']}): {len(blockers)} differences in what the research readers read")
    if blockers or not result["instruments"]:
        for line in blockers[:50]:
            print(f"  {line}")
        if len(blockers) > 50:
            print(f"  and {len(blockers) - 50} more")
        print("Not switched: the readers stay as they are.")
        return 3
    write_bar_source(settings, "market_store")
    print("The research readers read the market store.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
