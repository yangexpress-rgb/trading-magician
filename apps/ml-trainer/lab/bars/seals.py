"""The 2025 seals, enforced in the readers (ADR 0223 decision 8, N819).

The rules are the ones the ML and research code already keeps, gathered in one place so that a
bar read from the market store passes them before it leaves the database:

- **The holdout starts 2025-01-02** and everything dated on or after it is sealed: "No model
  choice, feature choice or setting may look at it. The holdout is scored once, at the end"
  (docs/ml/ml_model_spec_v1.md §3 rule 3 and §7; ml_model_spec_v2.md §6 "only for series that
  pass §5"; the Pattern Lab lockbox, design doc §16.9 and ADR 0208/0210; the meta-label spec §8
  and its "bars stop at 2024-12-31"; the index outlook spec §8 "holdout 2025-01-02+ stays sealed";
  in code ``lab.model.HOLDOUT_FROM``, ``lab.model_v2.LIMIT_DAY``, ``lab.outlook_discovery.HOLDOUT_FROM``).
- **A study may seal earlier, never later**: the volume-profile study reads before 2020-01-01 only
  (``lab.vp.definitions.SEALED_FROM``); discovery's stages 1-2 empty labels from 2022-01-01
  (``lab.outlook_discovery.SEALED_FROM``). Passed as ``study_seal``; the earlier date wins.
- **The holdout is opened once per series**: ``lab.model.stage_holdout`` writes ``holdout.json``
  first ("a crash part-way through still counts as the one look") and refuses a second run. A
  ``HoldoutGrant`` exists only for a series whose marker is there (opened) and is created by
  ``open_holdout`` only when it is not (exclusive create: the second opening is refused).
- **Live use reads forward** (the index-outlook runs, daily scoring after the holdout): frozen
  models score new days; labels from 2025-01-02 stay emptied downstream (``disc.seal``). A
  ``LiveGrant`` exists only when the settings name the outlook runs as reading the market store
  (``outlook_bar_source``), so no other caller reads past the seal through ``live``.

Purposes and what each may read:

=========  ======================================================================================
train      days before the seal (and before ``study_seal``)
validate   the same (2022-2024 is a validation period, the walk-forward's)
research   the same (exploration may not look at the holdout either)
evaluate   the same, and from 2025-01-02 only with a ``HoldoutGrant`` for the series scored
live       every day, only with a ``LiveGrant``
=========  ======================================================================================

A read whose range reaches the seal is refused (``SealedError``) unless the caller asks for
``truncate=True``, which ends it on the last unsealed day (what ``model_v2.data_limit`` does);
a read that starts on or after the seal is always refused for a sealed purpose.
"""

from __future__ import annotations

import datetime as dt
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

Purpose = Literal["train", "validate", "evaluate", "research", "live"]
PURPOSES: tuple[Purpose, ...] = ("train", "validate", "evaluate", "research", "live")
SEALED_PURPOSES: frozenset[str] = frozenset({"train", "validate", "evaluate", "research"})

#: The first sealed day: the holdout and the Pattern Lab lockbox (ml_model_spec_v1 §3 rule 3).
SEAL_FROM = "2025-01-02"


class SealedError(PermissionError):
    """A read reached sealed days for a purpose that may not see them."""


def _day(v: str | dt.date) -> str:
    s = v.isoformat() if isinstance(v, dt.date) else str(v)
    dt.date.fromisoformat(s)  # refuses anything that is not a day
    return s


def _previous_day(day: str) -> str:
    return (dt.date.fromisoformat(day) - dt.timedelta(days=1)).isoformat()


@dataclass(frozen=True)
class HoldoutGrant:
    """The holdout of one series has been opened (its marker exists): it may be read to score it."""

    series: str
    marker: Path

    def __post_init__(self) -> None:
        if not self.marker.is_file():
            raise SealedError(f"{self.series}: the holdout has not been opened ({self.marker} is missing)")

    @staticmethod
    def from_marker(series: str, marker: Path) -> "HoldoutGrant":
        """A grant for a series whose holdout was opened before (``holdout.json`` exists)."""
        return HoldoutGrant(series, Path(marker))


def open_holdout(series: str, marker: Path, why: str) -> HoldoutGrant:
    """Opens a series' holdout: the one look. Refused if it was opened before (scored once)."""
    marker = Path(marker)
    marker.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    except FileExistsError:
        raise SealedError(f"{series}: the holdout was opened already and is scored once ({marker})") from None
    with os.fdopen(fd, "w") as f:
        json.dump({"series": series, "why": why, "started_at": dt.datetime.now(dt.timezone.utc).isoformat()}, f)
    return HoldoutGrant(series, marker)


@dataclass(frozen=True)
class LiveGrant:
    """Forward reads for the live runs, only while the settings point the outlook runs at the store."""

    consumer: str

    def __post_init__(self) -> None:
        if self.consumer != "outlook":
            raise SealedError(f"Live reads are for the outlook runs only, not {self.consumer!r}")


def live_grant(outlook_bar_source: str) -> LiveGrant:
    """A live grant: only when ``outlook_bar_source`` is ``market_store`` (default ``lab``: none)."""
    if outlook_bar_source != "market_store":
        raise SealedError("The outlook runs read lab.bar (outlook_bar_source is not market_store)")
    return LiveGrant("outlook")


@dataclass(frozen=True)
class Window:
    """The days a read may return: [start, end], both inclusive, after the seals."""

    start: str
    end: str
    truncated: bool
    sealed_from: str | None  # None: nothing sealed for this read (live, or evaluate with a grant)


def seal_for(purpose: str, study_seal: str | dt.date | None = None) -> str:
    """The first sealed day for a sealed purpose: the holdout, or a study's earlier seal."""
    seal = SEAL_FROM
    if study_seal is not None:
        seal = min(seal, _day(study_seal))
    return seal


def allowed_window(
    purpose: str,
    start: str | dt.date,
    end: str | dt.date,
    *,
    grant: HoldoutGrant | LiveGrant | None = None,
    study_seal: str | dt.date | None = None,
    truncate: bool = False,
) -> Window:
    """The part of [start, end] that ``purpose`` may read, or ``SealedError``."""
    if purpose not in PURPOSES:
        raise ValueError(f"Unknown purpose {purpose!r}: one of {', '.join(PURPOSES)}")
    a, b = _day(start), _day(end)
    if a > b:
        raise ValueError(f"start {a} is after end {b}")
    if purpose == "live":
        if not isinstance(grant, LiveGrant):
            raise SealedError("A live read needs a LiveGrant (the outlook runs on the market store)")
        if study_seal is not None:
            raise ValueError("A live read has no study seal")
        return Window(a, b, False, None)
    if isinstance(grant, LiveGrant):
        raise SealedError(f"A LiveGrant does not open sealed days for {purpose}")
    seal = seal_for(purpose, study_seal)
    if purpose == "evaluate" and grant is not None:
        if not isinstance(grant, HoldoutGrant):
            raise SealedError("evaluate reads the holdout only with a HoldoutGrant")
        # The grant opens the holdout, never a study's own earlier seal.
        if study_seal is None or _day(study_seal) >= SEAL_FROM:
            return Window(a, b, False, None)
    elif grant is not None:
        raise SealedError(f"A HoldoutGrant opens the holdout for evaluate only, not {purpose}")
    if a >= seal:
        raise SealedError(f"{purpose}: {a} is sealed (days from {seal} are not read for {purpose})")
    if b >= seal:
        if not truncate:
            raise SealedError(
                f"{purpose}: the range {a} to {b} reaches sealed days (from {seal}); "
                "end it before the seal or pass truncate=True"
            )
        return Window(a, _previous_day(seal), True, seal)
    return Window(a, b, False, seal)


def check_rows(window: Window, days: list[str]) -> None:
    """Defence in depth: no row a reader returns may lie outside its window."""
    bad = [d for d in days if d < window.start or d > window.end]
    if bad:
        raise SealedError(f"A reader returned {len(bad)} rows outside {window.start} to {window.end}")
