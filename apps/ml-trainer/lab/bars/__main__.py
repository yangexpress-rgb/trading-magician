"""``python -m lab.bars status|compare|switch`` (N819, N866).

    python -m lab.bars status
    python -m lab.bars compare [--symbols AAPL,KO] [--from 2016-01-04] [--to 2026-12-23] [--out report.json]
    python -m lab.bars switch store [--accept-opens 2021-10-25:41] [--accept-after-membership N]
                                    [--accept-scaled N] [--out report.json]
    python -m lab.bars switch lab
    python -m lab.bars switch store|lab --outlook [--accept-days APTV:11 ...] [the same options]

``status`` prints where each reader takes its bars from (the switch) and the seal rules.
``compare`` reads lab.bar (DATABASE_URL, the companion's research database) and the market store
(its own address and Keychain password, or TM_MARKET_STORE_DSN) for the same instruments and
days, and reports per instrument what differs and which factor change explains it. It changes
nothing in either database and works whatever the switch says.
``switch store`` moves the research readers to the store: it first compares every instrument they
read, and leaves them where they are unless each one has the same days with exactly the same opens
and closes on both sides. The owner's exceptions, each for at most N instruments, which are listed:
``--accept-opens DAY:N``, opens that differ on that one day only; ``--accept-after-membership N``,
days only lab.bar has, all long after the stock left the index; ``--accept-scaled N``, opens and
closes that all differ by one ratio, so with the same returns. ``switch lab`` moves the readers
back. ``--accept-days SYMBOL:N`` accepts one instrument by name, with at most N days that differ
beyond tolerance or are held by one side only.

Each switch moves its own readers only: without ``--outlook`` the outlook's stays as it is, with it
the research readers' does. The outlook's compares every member of either index and the context
tickers. Its 09:10 run then reads the store, or lab.bar with the reason on its record and an alert
when the store's update for the prior session is not finished (``lab.outlook_source``); the 16:31
run reads lab.bar whatever the switch says.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import date

from . import LAB_FROM, SEAL_FROM, MarketStoreSource, lab_refs, load_settings
from .compare import Accept, exceptions, format_report, lab_ids_for, named_days, outlook_ids, research_ids, run_compare, switch_blockers
from .settings import store_conninfo, store_rounding, write_bar_source
from .sources import ny_today


def _accept(text: str) -> tuple[str, int]:
    day, _, count = text.partition(":")
    return date.fromisoformat(day).isoformat(), int(count)


def _named(text: str) -> tuple[str, int]:
    symbol, _, count = text.partition(":")
    return symbol.strip().upper(), int(count)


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
    w.add_argument("--accept-after-membership", dest="after", type=int, default=0, metavar="N",
                   help="let at most N instruments have more days in lab.bar long after they left the index")
    w.add_argument("--accept-scaled", dest="scaled", type=int, default=0, metavar="N",
                   help="let at most N instruments differ by one ratio on every day")
    w.add_argument("--accept-days", dest="named", type=_named, action="append", default=[], metavar="SYMBOL:N",
                   help="let this one instrument differ on at most N days")
    w.add_argument("--outlook", action="store_true", help="the outlook's switch, not the research readers'")
    w.add_argument("--out", help="write the comparison as JSON here")
    a = p.parse_args(argv)
    settings = load_settings()
    readers, which = ("outlook runs", "outlook_bar_source") if a.cmd == "switch" and a.outlook else ("research readers", "bar_source")
    if a.cmd == "status":
        print(f"settings file: {settings.path} ({'present' if settings.path and settings.path.is_file() else 'absent: defaults'})")
        print(f"research readers (model_v2 and meta sims, the VP study): {settings.bar_source}")
        print(f"outlook runs and their research (lake, context closes): {settings.outlook_bar_source}")
        print(f"seal: train, validate, research and evaluate read days before {SEAL_FROM}; "
              "evaluate reads the holdout with the series' opened holdout only; live (outlook) needs outlook_bar_source = market_store")
        return 0
    if a.cmd == "switch" and a.to == "lab":
        write_bar_source(settings, "lab", which)
        print(f"The {readers} read lab.bar.")
        return 0
    import psycopg  # noqa: PLC0415

    info = store_conninfo(settings)
    store_conn = psycopg.connect(info, autocommit=True) if isinstance(info, str) else psycopg.connect(autocommit=True, **info)
    store_conn.execute("set default_transaction_read_only = on")
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as lab_conn, store_conn:
        lab_conn.execute("set default_transaction_read_only = on")
        store = MarketStoreSource(store_conn, store_rounding())
        if a.cmd == "switch":
            result = run_compare(lab_conn, store, lab_refs(lab_conn, (outlook_ids if a.outlook else research_ids)(lab_conn)), LAB_FROM, ny_today())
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
    accept = Accept(a.accept, a.after, a.scaled, dict(a.named))
    blockers = switch_blockers(result, accept)
    names = exceptions(result, accept)
    for key, limit, text in (
        ("opens", a.accept[1] if a.accept else 0, f"Opens that differ on {a.accept[0]} only" if a.accept else ""),
        ("after_membership", a.after, "Days only in lab.bar, long after leaving the index"),
        ("scaled", a.scaled, "Every open and close in another scale, by one ratio"),
    ):
        if limit or (key == "opens" and a.accept):
            print(f"{text} ({len(names[key])}, at most {limit} accepted): {', '.join(names[key]) or 'none'}")
    for line in named_days(result, accept):
        print(line)
    print(f"{result['instruments']} instruments, {result['days_common']} days on both sides (store version {result['store_version']}, "
          f"data through {result['store_data_through']}): {len(blockers)} differences in what the {readers} read")
    if blockers or not result["instruments"]:
        for line in blockers[:50]:
            print(f"  {line}")
        if len(blockers) > 50:
            print(f"  and {len(blockers) - 50} more")
        print("Not switched: the readers stay as they are.")
        return 3
    write_bar_source(settings, "market_store", which)
    print(f"The {readers} read the market store.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
