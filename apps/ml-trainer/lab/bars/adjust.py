"""Adjusted bars from the market store's raw bars and factors, exactly as apps/market-store does.

A line-for-line port of ``apps/market-store/src/factors.ts`` (``multipliers``) and
``apps/market-store/src/adjust.ts`` (``adjustBars``), so a bar read here equals the bar the
store serves the app's back tests (ADR 0223 decision 3: adjusted series are computed, never
stored). Decimal.js there runs at 40 significant digits, half-up, and so does this: every
product and quotient is rounded to 40 digits in the same order, prices are then rounded to the
store's ``priceDecimals`` (half-up) and turned into doubles (both sides round the decimal text
to the nearest double). ``tests/fixtures/market_store_adjust_golden.json`` is checked by both
this module's tests and the store's own (``apps/market-store/src/adjust-golden.test.ts``), so
the two cannot drift apart unnoticed.
"""

from __future__ import annotations

import bisect
import decimal
from dataclasses import dataclass
from decimal import Decimal
from typing import Literal, Sequence

#: Decimal.js in factors.ts: ``Decimal.clone({ precision: 40, rounding: ROUND_HALF_UP })``.
CTX = decimal.Context(prec=40, rounding=decimal.ROUND_HALF_UP, Emin=-999999, Emax=999999)
ONE = Decimal(1)

Adjustment = Literal["raw", "split", "all"]
#: The app's names for Alpaca's adjustments (PriceAdjustment in @tm/domain).
APP_ADJUSTMENT: dict[str, Adjustment] = {"none": "raw", "split_only": "split", "split_and_dividend": "all"}

ROUNDING_MODES = {"half_up": decimal.ROUND_HALF_UP, "half_even": decimal.ROUND_HALF_EVEN}


@dataclass(frozen=True)
class EventFactors:
    """One ex-date's own multipliers from the instrument's current factor set (store.factor)."""

    ex_date: str
    split_ratio: str
    dividend_factor: str
    spinoff_factor: str
    status: str  # ok | vendor_adjusted (from Alpaca's adjusted bars, not a price; N838) | unpriced | pending


@dataclass(frozen=True)
class Rounding:
    """The store's settings (settings.json): priceDecimals (None keeps full precision), roundVolume."""

    price_decimals: int | None = 4
    round_volume: bool = True
    mode: str = "half_up"


@dataclass(frozen=True)
class RawBar:
    """A row of store.bar_1d_raw (or an intraday row on its New York day), numbers as text."""

    day: str
    t: str
    o: str
    h: str
    l: str  # noqa: E741 (the vendor's key)
    c: str
    v: str
    n: str | None
    vw: str | None


@dataclass(frozen=True)
class VendorBar:
    """A bar in Alpaca's shape, as the store serves it (adjust.ts VendorBar)."""

    t: str
    o: float
    h: float
    l: float  # noqa: E741
    c: float
    v: float
    n: float | None
    vw: float | None


@dataclass(frozen=True)
class Multiplier:
    split: Decimal
    all: Decimal


def live_events(events: Sequence[EventFactors], as_of: str) -> list[EventFactors]:
    """Ex-dates on or before ``as_of`` that are not pending, oldest first (factors.ts)."""
    return sorted((e for e in events if e.ex_date <= as_of and e.status != "pending"), key=lambda e: e.ex_date)


def multipliers(days: Sequence[str], events: Sequence[EventFactors], as_of: str) -> list[Multiplier]:
    """Cumulative [split, all] multipliers for each day: the product over every live ex-date after it."""
    live = live_events(events, as_of)
    s_split: list[Decimal] = [ONE]
    s_all: list[Decimal] = [ONE]
    for e in reversed(live):
        s = Decimal(e.split_ratio)
        s_split.insert(0, CTX.multiply(s_split[0], s))
        a = CTX.multiply(s_all[0], s)
        a = CTX.multiply(a, Decimal(e.dividend_factor))
        a = CTX.multiply(a, Decimal(e.spinoff_factor))
        s_all.insert(0, a)
    ex = [e.ex_date for e in live]
    out = []
    for day in days:
        k = bisect.bisect_right(ex, day)  # the first ex-date strictly after the day
        out.append(Multiplier(split=s_split[k], all=s_all[k]))
    return out


def _round(v: Decimal, places: int, mode: str) -> Decimal:
    return v.quantize(Decimal(1).scaleb(-places), rounding=ROUNDING_MODES[mode], context=CTX)


def adjust_bars(
    bars: Sequence[RawBar], events: Sequence[EventFactors], adjustment: Adjustment, as_of: str, rounding: Rounding
) -> list[VendorBar]:
    """Bars on an adjustment: raw untouched; adjusted = raw x multiplier, rounded per ``rounding``."""
    if adjustment == "raw":
        return [
            VendorBar(b.t, float(b.o), float(b.h), float(b.l), float(b.c), float(b.v),
                      None if b.n is None else float(b.n), None if b.vw is None else float(b.vw))
            for b in bars
        ]
    mults = multipliers([b.day for b in bars], events, as_of)

    def price(s: str, m: Decimal) -> float:
        v = CTX.multiply(Decimal(s), m)
        return float(v) if rounding.price_decimals is None else float(_round(v, rounding.price_decimals, rounding.mode))

    out = []
    for b, mm in zip(bars, mults):
        m = mm.split if adjustment == "split" else mm.all
        # Volume follows share counts: splits only, whatever the price adjustment.
        vol = CTX.divide(Decimal(b.v), mm.split)
        out.append(VendorBar(
            t=b.t, o=price(b.o, m), h=price(b.h, m), l=price(b.l, m), c=price(b.c, m),
            v=float(_round(vol, 0, rounding.mode)) if rounding.round_volume else float(vol),
            n=None if b.n is None else float(b.n),
            vw=None if b.vw is None else price(b.vw, m),
        ))
    return out
