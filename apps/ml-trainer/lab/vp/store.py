"""The 1-minute files `tm-companion lab-minute fetch` writes, and the daily facts the guards need.

One gzip CSV per session (`<dir>/<YYYY>/<day>.csv.gz`, columns symbol,ticker,minute,o,h,l,c,v,vw,n,
raw prices, minutes from New York midnight) beside a JSON manifest holding its sha256. A file whose
sha256 differs from its manifest is refused, and so is any day on or after the sealed date.
"""

from __future__ import annotations

import datetime as dt
import gzip
import hashlib
import io
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow.csv as pacsv

from .definitions import FIRST_TEST_FROM, FIRST_TEST_TO, assert_unsealed
from .events import Bars

GROUP = "sp500"


@dataclass(frozen=True)
class Day:
    day: str
    open_minute: int
    close_minute: int
    #: membership symbol -> rows fetched (0 = no bars at all)
    rows: dict[str, int]
    sha256: str
    path: Path


def manifests(folder: str | Path, start: str = FIRST_TEST_FROM, end: str = FIRST_TEST_TO) -> list[Day]:
    """Every stored session in [start, end], oldest first."""
    assert_unsealed(end)
    out: list[Day] = []
    for p in sorted(Path(folder).glob("[12][0-9][0-9][0-9]/*.json")):
        m = json.loads(p.read_text())
        if not (start <= m["day"] <= end):
            continue
        out.append(
            Day(
                m["day"], int(m["openMinute"]), int(m["closeMinute"]),
                {s["symbol"]: int(s["rows"]) for s in m["symbols"]}, m["sha256"], p.with_name(m["file"]),
            )
        )
    return out


def read_day(d: Day) -> dict[str, Bars]:
    """The session's bars by membership symbol (pre-market included), sorted by minute."""
    assert_unsealed(d.day)
    raw = d.path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != d.sha256:
        raise ValueError(f"{d.path}: sha256 differs from its manifest")
    table = pacsv.read_csv(io.BytesIO(gzip.decompress(raw)), convert_options=pacsv.ConvertOptions(
        column_types={"symbol": "string", "ticker": "string", "minute": "int32", "vw": "float64", "n": "float64"}
    ))
    cols = {c: table.column(c).to_numpy(zero_copy_only=False) for c in ("symbol", "minute", "o", "h", "l", "c", "v", "vw")}
    sym = cols["symbol"]
    order = np.lexsort((cols["minute"], sym))
    sym = sym[order]
    cuts = np.flatnonzero(sym[1:] != sym[:-1]) + 1
    out: dict[str, Bars] = {}
    for a, b in zip(np.concatenate(([0], cuts)), np.concatenate((cuts, [sym.size]))):
        idx = order[a:b]
        out[str(sym[a])] = Bars(
            cols["minute"][idx].astype(np.int64),
            cols["o"][idx].astype(float), cols["h"][idx].astype(float), cols["l"][idx].astype(float),
            cols["c"][idx].astype(float), cols["v"][idx].astype(float), cols["vw"][idx].astype(float),
        )
    return out


def regular(b: Bars, close_minute: int) -> Bars:
    return b.take((b.minute >= 570) & (b.minute < close_minute))


def premarket(b: Bars) -> Bars:
    return b.take((b.minute >= 240) & (b.minute < 570))


@dataclass(frozen=True)
class Daily:
    """Member days and the companion store's daily bar facts used by the guards."""

    #: symbol -> list of (from, to or None) membership spans (to exclusive)
    spans: dict[str, list[tuple[str, str | None]]]
    #: (symbol, day) -> (raw open, adjustment factor close_raw / close)
    bar: dict[tuple[str, str], tuple[float, float]]

    def member(self, symbol: str, day: str) -> bool:
        return any(a <= day and (b is None or day < b) for a, b in self.spans.get(symbol, ()))

    def members(self, day: str) -> list[str]:
        return sorted(s for s in self.spans if self.member(s, day))


def load_daily(conn: Any, start: str = FIRST_TEST_FROM, end: str = FIRST_TEST_TO) -> Daily:
    assert_unsealed(end)
    mem = conn.execute(
        "select symbol, instrument_id::text, from_date, to_date from lab.membership "
        "where group_id = %s and instrument_id is not null and from_date <= %s::date "
        "and (to_date is null or to_date > %s::date)",
        (GROUP, end, start),
    ).fetchall()
    spans: dict[str, list[tuple[str, str | None]]] = {}
    by_id: dict[str, set[str]] = {}
    for s, i, a, b in mem:
        spans.setdefault(s, []).append((str(a), str(b) if b else None))
        by_id.setdefault(i, set()).add(s)
    rows = conn.execute(
        "select instrument_id::text, day, open, close, close_raw from lab.bar where bar_size = '1d' "
        "and instrument_id = any(%s::text[]::uuid[]) and day between %s::date and %s::date",
        (sorted(by_id), (dt.date.fromisoformat(start) - dt.timedelta(days=60)).isoformat(), end),
    ).fetchall()
    bar: dict[tuple[str, str], tuple[float, float]] = {}
    for i, d, o, c, raw in rows:
        if raw is None or not c:
            continue
        f = float(raw) / float(c)
        for s in by_id[i]:
            bar[(s, str(d))] = (float(o) * f, f)
    return Daily(spans, bar)
