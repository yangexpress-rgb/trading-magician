"""Loads a discovery run's dataset from the ML host's local store and keeps its ledger (N747).

Reads only the companion's own Postgres: schema `lab` (labels, features, ranks,
market context, the column manifest, the run) and `lab.pattern_membership`
(who was in the S&P 500 on each day). Nothing here talks to the cloud.
"""

from __future__ import annotations

import hashlib
import io
import json
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

import numpy as np
import psycopg

from .engine import Dataset, Ledger
from .objective import canonical_spec

LIBRARY_VERSION = 1
GROUP = "sp500"

LEDGER = "lab.trial"
#: A benchmark repeats a finished run (N807): its trials are kept here, never in the discovery ledger.
BENCHMARK_LEDGER = "lab.benchmark_trial"

LEDGER_SCHEMA = """
CREATE TABLE IF NOT EXISTS {table} (
  run_id text NOT NULL,
  trial_no integer NOT NULL,
  fold integer NOT NULL,
  control boolean NOT NULL,
  rule text NOT NULL,
  levels double precision[] NOT NULL,
  train jsonb NOT NULL,
  test jsonb NOT NULL,
  PRIMARY KEY (run_id, trial_no)
)
"""

#: The members a discovery run is over: Pattern Lab's own list, which can be the corrected one (N904).
MEMBERS = "lab.pattern_membership"
_NAN_ARRAY = "array(select coalesce(x, 'NaN'::real) from unnest({col}) x)"


def load_spec(conn: psycopg.Connection, run_id: str) -> dict[str, Any]:
    row = conn.execute("select spec::text from lab.run where id = %s", (run_id,)).fetchone()
    if not row:
        raise SystemExit(f"run {run_id} is not on this computer")
    return json.loads(row[0])


class StoreUnfinished(Exception):
    """Features or ranks are being worked out again, so a run has to wait (N842)."""


@dataclass(frozen=True)
class DuringUpdate:
    """What a run started during an update leaves out (N949): the newest day, and each stock's
    days from its first really corrected bar (a company, volume or other correction) still being
    worked out again. Re-adjustments for a dividend move ratios by a rounding only (about 1e-4,
    inside T1) and are read as they stand; so are ranks being worked out again, whose old rows
    stay readable until one transaction replaces them all."""

    before: str  # days from this one on are left out
    skip: tuple[tuple[str, str], ...] = ()  # (instrument id, first day left out)

    def message(self) -> str:
        n = len(self.skip)
        stocks = f", {n} corrected {'stock' if n == 1 else 'stocks'} left out from {'its' if n == 1 else 'their'} correction" if n else ""
        return f"Started during a data update: data up to the day before {self.before}{stocks}"


def _unfinished(conn: psycopg.Connection) -> str | None:
    """Why the store is unfinished, or None."""
    for mark in ("features_stale", "features_from is not null"):
        if not _has_column(conn, "bar_state", mark.split()[0]):
            continue
        if conn.execute(f"select 1 from lab.bar_state where bar_size = '1d' and {mark} limit 1").fetchone():
            return "Some stocks' features are being worked out again"
    if _exists(conn, "lab.rank_state") and not conn.execute(
        "select 1 from lab.rank_state where bar_size = '1d' and version = %s", (LIBRARY_VERSION,)
    ).fetchone():
        return "Every day's ranks are being worked out again"
    if _has_column(conn, "rank_state", "redo_from") and conn.execute(
        "select 1 from lab.rank_state where bar_size = '1d' and version = %s and redo_from is not null",
        (LIBRARY_VERSION,),
    ).fetchone():
        return "The last days' ranks are being worked out again"
    return None


@contextmanager
def finished_store(conn: psycopg.Connection, during_update: bool = False) -> Iterator[DuringUpdate | None]:
    """One view of the store for everything read inside, refused while it is unfinished (N842).

    The companion replaces a stock's features, and later every day's ranks, in transactions of its
    own. Reading year by year outside one snapshot could take some years from before such a change
    and some from after it.

    With `during_update` (a discovery run, N949) an unfinished store is read all the same, leaving
    out what `DuringUpdate` says; it yields that, or None when the store is finished. It is still
    refused when no ranks are stored at all.
    """
    with conn.transaction():
        conn.execute("set transaction isolation level repeatable read, read only")
        why = _unfinished(conn)
        if why is None:
            yield None
            return
        if not during_update:
            raise StoreUnfinished(why)
        if not _exists(conn, "lab.feature_rank") or not conn.execute(
            "select 1 from lab.feature_rank where bar_size = '1d' and version = %s limit 1", (LIBRARY_VERSION,)
        ).fetchone():
            raise StoreUnfinished("Every day's ranks are being worked out again")
        newest = conn.execute(
            "select max(day)::text from lab.feature where bar_size = '1d' and version = %s", (LIBRARY_VERSION,)
        ).fetchone()
        skip: tuple[tuple[str, str], ...] = ()
        if _has_column(conn, "bar_state", "changed_from"):
            skip = tuple(
                (r[0], r[1])
                for r in conn.execute(
                    "select instrument_id::text, changed_from::text from lab.bar_state"
                    " where bar_size = '1d' and changed_from is not null order by 1"
                ).fetchall()
            )
        yield DuringUpdate(before=(newest[0] if newest and newest[0] else "9999-12-31"), skip=skip)


def _left_out(during: DuringUpdate | None, day_sql: str) -> tuple[str, dict[str, Any]]:
    """The SQL that leaves out what a run started during an update may not read, and its values."""
    if during is None:
        return "", {}
    return (
        f""" and {day_sql} < %(du_before)s::date
               and not exists (select 1 from unnest(%(du_ids)s::uuid[], %(du_from)s::date[]) du(id, d)
                                where du.id = l.instrument_id and {day_sql} >= du.d)""",
        {
            "du_before": during.before,
            "du_ids": [i for i, _ in during.skip],
            "du_from": [d for _, d in during.skip],
        },
    )


def _exists(conn: psycopg.Connection, table: str) -> bool:
    row = conn.execute("select to_regclass(%s) is not null", (table,)).fetchone()
    return bool(row and row[0])


def _has_column(conn: psycopg.Connection, table: str, column: str) -> bool:
    row = conn.execute(
        "select 1 from information_schema.columns where table_schema = 'lab' and table_name = %s and column_name = %s",
        (table, column),
    ).fetchone()
    return bool(row)


def members_view(conn: psycopg.Connection) -> str:
    """Where the members are read: a database the companion has not opened since N904 has the one list."""
    return MEMBERS if _exists(conn, MEMBERS) else "lab.membership"


def load_dataset(
    conn: psycopg.Connection, run_id: str, search_from: str, search_to: str, during: DuringUpdate | None = None
) -> Dataset:
    members = members_view(conn)
    left_out, left_out_args = _left_out(during, "l.day")
    manifest = conn.execute(
        "select idx, key, kind from lab.column_manifest where version = %s order by idx", (LIBRARY_VERSION,)
    ).fetchall()
    own = [k for _, k, kind in manifest if kind == "own"]
    rank = [k for _, k, kind in manifest if kind == "rank"]
    market = [k for _, k, kind in manifest if kind == "market"]
    columns = own + rank + market

    days = [
        r[0]
        for r in conn.execute(
            "select distinct day::text from lab.label where run_id = %s order by 1", (run_id,)
        ).fetchall()
        if during is None or r[0] < during.before
    ]
    day_ix = {d: i for i, d in enumerate(days)}
    mkt: dict[str, np.ndarray] = {}
    for d, v in conn.execute(
        f"select day::text, {_NAN_ARRAY.format(col='v')} from lab.market where bar_size = '1d' and version = %s and day between %s and %s",
        (LIBRARY_VERSION, search_from, search_to),
    ):
        mkt[d] = np.asarray(v, dtype=np.float32)
    nan_mkt = np.full(len(market), np.nan, dtype=np.float32)

    inst_ix: dict[str, int] = {}
    parts: dict[str, list[Any]] = {k: [] for k in ("X", "ret", "win", "day", "exit", "inst")}
    years = sorted({d[:4] for d in days})
    for year in years:
        rows = conn.execute(
            f"""
            select l.instrument_id::text, l.day::text, l.exit_day::text, l.ret, l.win,
                   {_NAN_ARRAY.format(col='f.v')}, {_NAN_ARRAY.format(col='r.v')}
              from lab.label l
              join lab.feature f on f.instrument_id = l.instrument_id and f.bar_size = '1d'
                   and f.version = %(v)s and f.day = l.day
              left join lab.feature_rank r on r.instrument_id = l.instrument_id and r.bar_size = '1d'
                   and r.version = %(v)s and r.day = l.day
             where l.run_id = %(run)s and l.day between %(a)s and %(b)s
               and exists (select 1 from {members} p
                            where p.group_id = %(g)s and p.instrument_id = l.instrument_id
                              and p.from_date <= l.day and (p.to_date is null or l.day < p.to_date))
               {left_out}
             order by l.day, l.instrument_id
            """,
            {
                "v": LIBRARY_VERSION,
                "run": run_id,
                "a": f"{year}-01-01",
                "b": f"{year}-12-31",
                "g": GROUP,
                **left_out_args,
            },
        ).fetchall()
        if not rows:
            continue
        n = len(rows)
        X = np.full((n, len(columns)), np.nan, dtype=np.float32)
        for i, (inst, d, ex, ret, win, fv, rv) in enumerate(rows):
            X[i, : len(own)] = fv[: len(own)]
            if rv is not None:
                X[i, len(own) : len(own) + len(rank)] = rv[: len(rank)]
            X[i, len(own) + len(rank) :] = mkt.get(d, nan_mkt)[: len(market)]
            parts["ret"].append(ret)
            parts["win"].append(win)
            parts["day"].append(day_ix[d])
            parts["exit"].append(day_ix.get(ex, len(days)))
            parts["inst"].append(inst_ix.setdefault(inst, len(inst_ix)))
        parts["X"].append(X)

    left = {
        r[0]
        for r in conn.execute(
            f"""select instrument_id::text from {members} where group_id = %s
                and instrument_id is not null group by instrument_id having bool_and(to_date is not null)""",
            (GROUP,),
        ).fetchall()
    }
    by_ix = {i: k for k, i in inst_ix.items()}
    inst = np.asarray(parts["inst"], dtype=np.int64)
    left_index = np.array([by_ix[i] in left for i in range(len(by_ix))], dtype=bool)[inst] if len(inst) else np.zeros(0, bool)

    # Member-days without a daily bar, by year (O315 bias bound): members with no listing, and
    # listed members on days their bars don't reach (late starts, early stops, empty feeds).
    unpriced: dict[int, int] = {}
    for y, n in conn.execute(
        f"""select extract(year from d)::int, count(*)::int
             from {members} p,
                  lateral unnest(%s::text[]::date[]) as d
            where p.group_id = %s
              and p.from_date <= d and (p.to_date is null or d < p.to_date)
              and not exists (select 1 from lab.bar b
                               where b.instrument_id = p.instrument_id and b.bar_size = '1d' and b.day = d)
            group by 1""",
        (days, GROUP),
    ).fetchall():
        unpriced[int(y)] = int(n)

    return Dataset(
        X=np.concatenate(parts["X"]) if parts["X"] else np.zeros((0, len(columns)), np.float32),
        ret=np.asarray(parts["ret"], dtype=np.float64),
        win=np.asarray(parts["win"], dtype=bool),
        day=np.asarray(parts["day"], dtype=np.int64),
        exit_day=np.asarray(parts["exit"], dtype=np.int64),
        inst=inst,
        days=days,
        columns=columns,
        left_index=left_index,
        unpriced_by_year=unpriced,
        market_cols=tuple(range(len(own) + len(rank), len(columns))),
    )


#: Hourly bars of regular hours on a full day (N914).
HOURS_PER_DAY = 7
#: Bars of regular hours on a full day, by period (N914 hourly, N915 5-minute).
BARS_PER_DAY = {"1h": HOURS_PER_DAY, "5m": 78, "1m": 390}
_WORDS = {"1h": "hourly", "5m": "5-minute", "1m": "1-minute"}


def _months(search_from: str, search_to: str) -> list[tuple[str, str]]:
    """Calendar months from one day to another, clipped to them, as (first, last) day pairs."""
    out: list[tuple[str, str]] = []
    y, m = int(search_from[:4]), int(search_from[5:7])
    while (y, m) <= (int(search_to[:4]), int(search_to[5:7])):
        nxt = (y + 1, 1) if m == 12 else (y, m + 1)
        last = (np.datetime64(f"{nxt[0]:04d}-{nxt[1]:02d}-01") - np.timedelta64(1, "D")).astype(str)
        out.append((max(f"{y:04d}-{m:02d}-01", search_from), min(str(last), search_to)))
        y, m = nxt
    return out


def load_dataset_1h(
    conn: psycopg.Connection, run_id: str, search_from: str, search_to: str, during: DuringUpdate | None = None
) -> Dataset:
    """An hourly run's rows (N914); see load_dataset_intraday."""
    return load_dataset_intraday(conn, run_id, search_from, search_to, "1h", during)


def load_dataset_5m(
    conn: psycopg.Connection, run_id: str, search_from: str, search_to: str, during: DuringUpdate | None = None
) -> Dataset:
    """A 5-minute run's rows (N915); see load_dataset_intraday."""
    return load_dataset_intraday(conn, run_id, search_from, search_to, "5m", during)


def load_dataset_1m(
    conn: psycopg.Connection, run_id: str, search_from: str, search_to: str, during: DuringUpdate | None = None
) -> Dataset:
    """A 1-minute run's rows (N916); see load_dataset_intraday."""
    return load_dataset_intraday(conn, run_id, search_from, search_to, "1m", during)


def load_dataset_intraday(
    conn: psycopg.Connection,
    run_id: str,
    search_from: str,
    search_to: str,
    period: str,
    during: DuringUpdate | None = None,
) -> Dataset:
    """An intraday run's rows: (member stock, bar) with a label, in the search period.

    The engine's "days" are the bars here: excess is over the stocks' average in the same bar,
    the walk-forward years are the bars' years. The features are stored as float32 rows
    (`bytea`). The rows are counted first and the feature matrix filled a month at a time, so a
    5-minute run holds one copy of it and one month of rows from the database at once.
    """
    if period not in BARS_PER_DAY:
        raise SystemExit(f"Unknown bar {period}")
    t = {
        name: f"lab.{name}_{period}"
        for name in ("column_manifest", "label", "market", "feature", "feature_rank", "bar", "bar_state")
    }
    members = members_view(conn)
    manifest = conn.execute(
        f"select idx, key, kind from {t['column_manifest']} where version = %s order by idx", (LIBRARY_VERSION,)
    ).fetchall()
    if not manifest:
        raise SystemExit(
            f"This computer has no {_WORDS[period]} features yet (tm-companion lab-hourly features --bar {period})"
        )
    own = [k for _, k, kind in manifest if kind == "own"]
    rank = [k for _, k, kind in manifest if kind == "rank"]
    market = [k for _, k, kind in manifest if kind == "market"]
    columns = own + rank + market
    n_own, n_rank, n_mkt = len(own), len(rank), len(market)
    ts_text = "to_char({c} at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')"

    days = [
        r[0]
        for r in conn.execute(
            f"select distinct {ts_text.format(c='ts')} from {t['label']} where run_id = %s order by 1", (run_id,)
        ).fetchall()
        if during is None or r[0][:10] < during.before
    ]
    left_out, left_out_args = _left_out(during, "l.ts::date")
    day_ix = {d: i for i, d in enumerate(days)}
    mkt: dict[str, np.ndarray] = {}
    for d, v in conn.execute(
        f"select {ts_text.format(c='ts')}, v from {t['market']} where version = %s and ts::date between %s and %s",
        (LIBRARY_VERSION, search_from, search_to),
    ):
        mkt[d] = np.frombuffer(v, dtype="<f4")[:n_mkt]
    nan_mkt = np.full(n_mkt, np.nan, dtype=np.float32)
    nan_rank = np.full(n_rank, np.nan, dtype=np.float32).tobytes()

    def rows_sql(rank_join: str) -> str:
        return f"""
              from {t['label']} l
              join {t['feature']} f on f.instrument_id = l.instrument_id and f.version = %(v)s and f.ts = l.ts
              {rank_join}
             where l.run_id = %(run)s and l.ts >= %(a)s::date and l.ts < (%(b)s::date + 1)
               and exists (select 1 from {members} p
                            where p.group_id = %(g)s and p.instrument_id = l.instrument_id
                              and p.from_date <= f.day and (p.to_date is null or f.day < p.to_date))
               {left_out}"""

    rank_join = (
        f"left join {t['feature_rank']} r on r.instrument_id = l.instrument_id and r.version = %(v)s and r.ts = l.ts"
    )
    whole = {"v": LIBRARY_VERSION, "run": run_id, "a": search_from, "b": search_to, "g": GROUP, **left_out_args}
    total = int(conn.execute(f"select count(*) {rows_sql('')}", whole).fetchone()[0])
    X = np.full((total, len(columns)), np.nan, dtype=np.float32)
    ret = np.empty(total, dtype=np.float64)
    win = np.empty(total, dtype=bool)
    day = np.empty(total, dtype=np.int64)
    exit_day = np.empty(total, dtype=np.int64)
    inst = np.empty(total, dtype=np.int64)
    inst_ix: dict[str, int] = {}
    at = 0
    for a, b in _months(search_from, search_to):
        rows = conn.execute(
            f"""
            select l.instrument_id::text, {ts_text.format(c='l.ts')}, {ts_text.format(c='l.exit_ts')},
                   l.ret, l.win, f.v, r.v
            {rows_sql(rank_join)}
             order by l.ts, l.instrument_id
            """,
            {**whole, "a": a, "b": b},
        ).fetchall()
        if not rows:
            continue
        n = len(rows)
        if at + n > total:
            raise SystemExit("The labels changed while the run was reading them")
        sl = slice(at, at + n)
        X[sl, :n_own] = np.frombuffer(b"".join(bytes(r[5]) for r in rows), dtype="<f4").reshape(n, -1)[:, :n_own]
        if n_rank:
            X[sl, n_own : n_own + n_rank] = np.frombuffer(
                b"".join(bytes(r[6]) if r[6] is not None else nan_rank for r in rows), dtype="<f4"
            ).reshape(n, -1)[:, :n_rank]
        if n_mkt:
            X[sl, n_own + n_rank :] = np.stack([mkt.get(r[1], nan_mkt) for r in rows])
        ret[sl] = [r[3] for r in rows]
        win[sl] = [r[4] for r in rows]
        day[sl] = [day_ix[r[1]] for r in rows]
        exit_day[sl] = [day_ix.get(r[2], len(days)) for r in rows]
        inst[sl] = [inst_ix.setdefault(r[0], len(inst_ix)) for r in rows]
        at += n
        del rows
    if at != total:
        X, ret, win, day, exit_day, inst = X[:at], ret[:at], win[:at], day[:at], exit_day[:at], inst[:at]

    left = {
        r[0]
        for r in conn.execute(
            f"""select instrument_id::text from {members} where group_id = %s
                and instrument_id is not null group by instrument_id having bool_and(to_date is not null)""",
            (GROUP,),
        ).fetchall()
    }
    by_ix = {i: k for k, i in inst_ix.items()}
    left_index = np.array([by_ix[i] in left for i in range(len(by_ix))], dtype=bool)[inst] if len(inst) else np.zeros(0, bool)
    # Member-days without a daily bar, by year (O315), counted in bars so they weigh as the rows do.
    unpriced: dict[int, int] = {}
    session_days = sorted({d[:10] for d in days})
    # 1-minute bars cover only each year's chosen stocks (N916): only theirs can lack a bar.
    chosen = (
        f"""and exists (select 1 from {t['bar_state']} s where s.instrument_id = p.instrument_id
                       and s.year = extract(year from d)::int and s.bars > 0)"""
        if period == "1m"
        else ""
    )
    for y, n in conn.execute(
        f"""select extract(year from d)::int, count(*)::int
             from {members} p,
                  lateral unnest(%s::text[]::date[]) as d
            where p.group_id = %s
              and p.from_date <= d and (p.to_date is null or d < p.to_date)
              and not exists (select 1 from {t['bar']} b where b.instrument_id = p.instrument_id and b.day = d)
              {chosen}
            group by 1""",
        (session_days, GROUP),
    ).fetchall():
        unpriced[int(y)] = int(n) * BARS_PER_DAY[period]

    return Dataset(
        X=X,
        ret=ret,
        win=win,
        day=day,
        exit_day=exit_day,
        inst=inst,
        days=days,
        columns=columns,
        left_index=left_index,
        unpriced_by_year=unpriced,
        market_cols=tuple(range(n_own + n_rank, len(columns))),
        bars_per_day=BARS_PER_DAY[period],
    )


def fingerprint(ds: Dataset, spec: dict[str, Any]) -> str:
    """The dataset's snapshot fingerprint: same data and spec, same fingerprint. A default
    period and source are left out of the spec first (N898), so a daily search keeps the
    fingerprint it had before those fields existed."""
    h = hashlib.sha256()
    h.update(json.dumps(canonical_spec(spec), sort_keys=True).encode())
    h.update(json.dumps(ds.columns).encode())
    h.update(np.ascontiguousarray(ds.day).tobytes())
    h.update(np.ascontiguousarray(ds.inst).tobytes())
    h.update(np.ascontiguousarray(ds.ret).tobytes())
    h.update(np.nan_to_num(ds.X, nan=-9e9).tobytes())
    return h.hexdigest()[:16]


def save_ledger(
    conn: psycopg.Connection, run_id: str, ledger: Ledger, columns: list[str], table: str = LEDGER
) -> None:
    conn.execute(LEDGER_SCHEMA.format(table=table))
    conn.execute(f"delete from {table} where run_id = %s", (run_id,))
    buf = io.StringIO()
    with conn.cursor().copy(
        f"copy {table} (run_id, trial_no, fold, control, rule, levels, train, test) from stdin"
    ) as copy:
        for t in ledger.trials:
            rule = " and ".join(f"{columns[a.col]} {'>=' if a.side == 'ge' else '<='} q{a.q:.1f}" for a in t.atoms)
            copy.write_row(
                (run_id, t.no, t.fold, t.control, rule, list(t.levels), json.dumps(t.train.as_dict()), json.dumps(t.test.as_dict()))
            )
    del buf
