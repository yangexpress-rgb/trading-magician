"""Which daily bars one outlook run reads, decided once per run (spec reading 69).

The 09:10 run reads the market store once ``outlook_bar_source`` is ``market_store`` (N866), but it
must not depend on the store's night update alone (reviewer, 2026-12-26): when the update for the
prior session is not finished, or the store cannot be read for any other reason, the whole run
reads the companion's own bars, ``lab.bar``, as it did before the switch. That is never silent. The
run's result names the source it used and why (``bars``), the companion keeps it with the snapshot,
and the app raises an alert.

One source per run: everything the run needs from the store (the members' bars and the context
tickers' closes) is read here, at once and as of one moment, before anything is worked out. A store
that stops half way through changes nothing after that, and no run mixes the two.

- ``choose``: the snapshot's bars, with the way back to ``lab.bar``.
- ``again``: the source a frozen snapshot was made on, for its reconciliation; no other stands in.
- ``LAB``: the outcome run's (16:31), always: it reads the session's own bars, which the store has
  only after its night update.

Without a run (the feature table, a study, ``outlook_inputs build``) the switch alone decides, and
a store that cannot be read is an error.
"""

from __future__ import annotations

import datetime as dt
import os
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any

#: What ``load_lake`` reads of a member's day.
COLUMNS = ("day", "open", "close", "close_raw")
#: One query of the store may take this long, a connection to it ten seconds: then the run goes on
#: without it, with time left before the open.
STATEMENT_TIMEOUT_S = 60
CONNECT_TIMEOUT_S = 10
#: What the store may be fetching without touching a daily bar, a factor or a ticker.
NOT_DAILY = ("intraday", "options", "option_chains", "option-files", "index_history")


@dataclass(frozen=True)
class RunBars:
    """The daily bars of one run: ``lab.bar``, or what was read of the store."""

    source: str = "lab"
    #: What the record says; None while the switch is on ``lab.bar``, so such a run's result is as it always was.
    meta: dict[str, Any] | None = None
    through: str | None = None
    #: The store's member rows (instrument id, ``COLUMNS``) and context closes (symbol, day, close).
    members: list[tuple[Any, ...]] = field(default_factory=list)
    context: list[tuple[str, dt.date, float]] = field(default_factory=list)
    ids: frozenset[str] = frozenset()

    def rows(self, ids: list[str], columns: tuple[str, ...], through: str | None) -> list[tuple[Any, ...]]:
        """The store's rows as ``outlook.outlook_bars`` gives them."""
        if through != self.through or not set(ids) <= self.ids:
            raise ValueError(f"The run read the market store through {self.through} for {len(self.ids)} members, not through {through} for these {len(ids)}")
        want = set(ids)
        at = [0, *(1 + COLUMNS.index(c) for c in columns)]
        return [tuple(r[k] for k in at) for r in self.members if r[0] in want]


LAB = RunBars()
_run: RunBars | None = None


def current() -> RunBars | None:
    """The run's bars, or None outside a run."""
    return _run


@contextmanager
def reading(bars: RunBars) -> Iterator[RunBars]:
    """Everything read inside takes its daily bars from ``bars``."""
    global _run
    before, _run = _run, bars
    try:
        yield bars
    finally:
        _run = before


def _said(e: Exception) -> str:
    return " ".join(f"{type(e).__name__}: {e}".split())[:300]


def choose(conn: Any, prior: str) -> RunBars:
    """The bars of a snapshot whose newest session is ``prior``."""
    from lab import bars as lb

    try:
        settings = lb.load_settings()
        if settings.source_for("outlook") == "lab":
            return LAB
        return read_store(conn, settings, prior)
    except lb.settings.SettingsError as e:
        # The file that names the source cannot be read, or the store's password or address.
        reason = f"The bar settings could not be used: {e}"
    except lb.StoreNotReadyError as e:
        reason = str(e)
    except (lb.NotInStoreError, lb.NotHeldError) as e:
        reason = f"The market store does not hold every bar the run needs: {e}"
    except Exception as e:  # noqa: BLE001 - whatever is wrong with the store, the run goes on without it
        reason = f"The market store could not be read: {_said(e)}"
    return RunBars(meta={"wanted": "market_store", "source": "lab", "reason": " ".join(reason.split())[:400]})


def again(conn: Any, made_on: dict[str, Any] | None, prior: str) -> RunBars:
    """The source a frozen snapshot's record names (``bars``; none: ``lab.bar``)."""
    from lab import bars as lb
    from lab.outlook_live import NotReady

    if (made_on or {}).get("source", "lab") == "lab":
        return LAB
    try:
        return read_store(conn, lb.load_settings(), prior)
    except Exception as e:  # noqa: BLE001 - tried again later; the other source would show differences of its own
        raise NotReady(f"the snapshot was made on the market store's bars, which cannot be read now: {_said(e)}") from e


def member_ids(conn: Any) -> list[str]:
    """Every instrument ``load_lake`` reads: the members of both indexes since the lab's first day."""
    from lab import outlook as ol

    return sorted(r[0] for r in conn.execute(
        "select distinct instrument_id::text from lab.membership where group_id = any(%s) and instrument_id is not null",
        (list(ol.INDEXES.values()),),
    ).fetchall())


def context_ids(conn: Any) -> dict[str, str]:
    """The context tickers' instruments: id -> symbol."""
    from lab import outlook_features as of

    return dict(conn.execute(
        "select instrument_id::text, symbol from lab.context_symbol where symbol = any(%s)", (list(of.CROSS_ASSET),)
    ).fetchall())


def read_store(conn: Any, settings: Any, prior: str) -> RunBars:
    """All the run needs of the store through ``prior``, or an error that says what is missing."""
    from lab import bars as lb
    from lab import outlook as ol

    os.environ.setdefault("PGCONNECT_TIMEOUT", str(CONNECT_TIMEOUT_S))
    ids, context = member_ids(conn), context_ids(conn)
    source, store = lb.open_source("outlook", conn, _on_store(settings))
    assert isinstance(source, lb.MarketStoreSource)
    try:
        store.execute(f"set statement_timeout = '{STATEMENT_TIMEOUT_S}s'")
        # One moment of the store for all of it: its night update writes bars as they come.
        store.execute("begin isolation level repeatable read read only")
        version, through = finished_update(store, prior)
        grant = lb.live_grant("market_store")
        members = lb.read_lab_shape(source, "live", lb.lab_refs(conn, ids), ol.DATA_FROM, prior, COLUMNS, grant=grant)
        held = {r[0] for r in members if str(r[1]) == prior}
        # Members of that day only: under a former member's ticker lab.bar goes on with a later company's bars.
        own = [r[0] for r in conn.execute(
            "select distinct b.instrument_id::text from lab.bar b join lab.membership m using (instrument_id) "
            "where b.bar_size = '1d' and b.day = %s::date and m.group_id = any(%s) and m.from_date <= b.day and (m.to_date is null or m.to_date > b.day)",
            (prior, list(ol.INDEXES.values())),
        ).fetchall()]
        if lacking := sorted(set(own) - held):
            names = sorted(r.symbol or r.id for r in lb.lab_refs(conn, lacking))
            raise lb.NotHeldError(f"no bar for {prior} of {len(names)} member(s) the companion has one of: {', '.join(names[:12])}")
        closes = lb.read_lab_shape(source, "live", lb.lab_refs(conn, sorted(context)), ol.DATA_FROM, lb.sources.ny_today(),
                                   ("day", "close"), grant=grant) if context else []
    finally:
        store.close()
    return RunBars("market_store", {"wanted": "market_store", "source": "market_store", "version": version, "through": through},
                   prior, members, [(context[i], d, c) for i, d, c in closes], frozenset(ids))


def finished_update(store: Any, prior: str) -> tuple[int, str]:
    """The night update that covers ``prior``: its version and last day.

    Not ``data_through`` of the newest finished version: any fetch that closes writes it, from the raw
    bars alone, also after a night that broke off before the adjusted ones. Raw bars and factors are
    written as they come, so nothing is read either while something that writes daily bars is running."""
    from lab import bars as lb

    done = store.execute(
        "select version, detail->>'to' from store.store_version where kind = 'update' and status = 'done' "
        "and detail->>'dataset' is null and detail->>'to' is not null order by detail->>'to' desc, version desc limit 1"
    ).fetchone()
    if not done or done[1] < prior:
        held = f"its newest finished one reaches {done[1]}" if done else "it has finished none yet"
        raise lb.StoreNotReadyError(f"The market store's night update for {prior} is not finished ({held})")
    # A run that was killed stays "running": half a day later it is no longer taken for one.
    busy = store.execute(
        "select version, coalesce(detail->>'dataset', kind) from store.store_version where status = 'running' "
        "and started_at > now() - interval '12 hours' and coalesce(detail->>'dataset', '') <> all(%s) order by version desc limit 1",
        (list(NOT_DAILY),),
    ).fetchone()
    if busy:
        raise lb.StoreNotReadyError(f"The market store is being written (version {busy[0]}, {busy[1]})")
    return int(done[0]), done[1]


def _on_store(settings: Any) -> Any:
    """The settings with the outlook on the store: a snapshot made there is reconciled there after a switch back."""
    from dataclasses import replace

    return replace(settings, outlook_bar_source="market_store")
