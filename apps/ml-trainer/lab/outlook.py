"""Daily index outlook (docs/ml/ml_index_outlook_spec_v1.md): the member rebuild behind it.

    python -m lab.outlook check  --home <companion home> [--through DAY]
    python -m lab.outlook setups --home <companion home> [--through DAY]

SPX and NDX have no intraday bars in our sources, so the 09:35 level, the implied
pre-market move and the rebuilt close come from the members: point-in-time
membership, weights from share counts as filed times price (NDX with its caps,
reading 17), and the members' daily and pre-market bars (readings 1-3, 16, 23, 24).

This module is the repo's one definition of that rebuild. It was ported from the
measurement scripts behind the data check and the Phase 1 setup report
(reading 25 lists what was kept and what was changed); `check` measures it against
the official closes and `setups` prints the setup report's tables, so the Mac can
hold both against the numbers in those reports.

Everything reads the companion's own store (DATABASE_URL); nothing leaves the computer.
"""

from __future__ import annotations

import argparse
import bisect
import datetime as dt
import json
import math
import os
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable

import numpy as np

CODE_VERSION = "index-outlook 12"
DATA_FROM = "2016-01-04"
#: Index key -> the membership group it is rebuilt from.
INDEXES = {"spx": "sp500", "ndx": "ndx"}
#: Official close series (lab.index_series) per index.
OFFICIAL = {"spx": "spx", "ndx": "ndx"}

# --- thresholds, as measured (reading 25) -----------------------------------------------

#: A jump in adjusted/raw price this large is looked up as a split...
SPLIT_JUMP = (0.84, 1.2)
#: ...and counts as one within this log distance of a common split ratio.
SPLIT_TOLERANCE = 0.02
#: Raw and adjusted returns this far apart mean a split, spin-off or large special dividend:
#: the adjusted return is used that day (ordinary dividends stay a price fall, as in a price index).
ADJUSTED_RETURN_GAP = 0.03
#: A member move this large against the prior close is left out as a bad price.
BAD_MOVE = 0.5
#: A filed count this many times off its neighbours is rejected.
COUNT_REJECT = 1.8
# A count is used for this many calendar days after its filing; then a newer source is looked for.
COUNT_MAX_AGE_DAYS = 400
# A filed count below this is a placeholder (a shell company before a merger or spin-off), not a count.
MIN_COUNT = 1e6
# A count the neighbours reject stands when a weighted-average count this near, for a period
# ending from 100 days before it to 400 days after, shows the same level (a merger's new count).
CONFIRM_NEAR = 1.5
CONFIRM_DAYS = (-100, 400)
#: Share of index weight that needs a 09:35 price for the co and oc labels (reading 23).
LABEL_WEIGHT = 0.95
#: Breadth needs this share of members with 200 bars.
BREADTH_COVERAGE = 0.8
BREADTH_BARS = 200

_SPLIT_PARTS = (1, 2, 3, 4, 5, 6, 7, 8, 10, 15, 20, 25, 30, 50)
SPLIT_RATIOS = sorted(
    {a / b for a in _SPLIT_PARTS for b in _SPLIT_PARTS if a == 1 or b == 1 or (a, b) in ((3, 2), (4, 3), (5, 4), (2, 3))}
    - {1.0}
)

#: Before the close a split is assumed only when the price has at least halved or doubled against
#: the prior close (reading 31): since 2016 every pre-market price at such a ratio was a split,
#: while one near 5:4, 4:3 or 3:2 upward was news 67 times in 68.
LIVE_SPLIT_RATIOS = [q for q in SPLIT_RATIOS if q <= 0.5 or q >= 2]
#: A price near two thirds of the prior close is a 3:2 split or bad news about as often: it is left out.
LIVE_SPLIT_UNCLEAR = (2 / 3,)

# --- hand tables (reading 25) ------------------------------------------------------------

#: Ordinary shares -> depositary shares, for filed counts of foreign filers.
ADR_RATIO = {"NTES": 1 / 25, "JD": 1 / 2, "SHPG": 1 / 3, "BIDU": 1 / 8, "VOD": 1 / 10, "PDD": 1 / 4}
#: NDX weights ADRs and New York registry shares on the US-listed shares only (reading 17).
NDX_US_LISTED_SHARE = {"ASML": 0.22, "AZN": 0.187}
#: Nasdaq's low-float rule, in force from 2026-05-01 (reading 31): a member is weighted on the
#: lesser of its listed shares and three times its free float. Per member: the day a float
#: takes effect in the index (its entry, or a quarterly rebalance) and the free float in shares;
#: infinite from the day its float is above a third of the listed shares and the rule lets go.
#: Hand-kept and provisional: Nasdaq does not publish the floats it uses. SPCX from its entry
#: on the float at listing; from the September 2026 rebalance on the float that fits its
#: published weight after that rebalance (2.82%); from December 2026 free of the rule (lock-up
#: releases put the float above a third: an inference, not a filed figure). ARM from the June
#: 2026 rebalance, when the rule first reached members already in the index. ANT from its
#: entry on the shares sold in its offering (the rest is locked up or held by insiders).
NDX_FLOAT_MULTIPLE = 3.0
NDX_LOW_FLOAT: dict[str, tuple[tuple[str, float], ...]] = {
    "SPCX": (("2026-07-07", 6.389e8), ("2026-09-21", 1.4e9), ("2026-12-21", math.inf)),
    "ARM": (("2026-06-22", 1.41e8),),
    "ANT": (("2026-12-21", 1.127e9),),
}
#: Members whose weight rests on an unconfirmed float or class count (reading 35): a snapshot in
#: which they carry weight is marked "weights estimated" in the record and on the card. A
#: symbol leaves the set once an index fund's published holdings confirm its weight (weights
#: only: a fund's prices never stand in for the index).
WEIGHTS_UNCONFIRMED = frozenset({"SPCX", "ANT"})

# The expected one-day range (spec section 4; owner, 2026-12-18): SPX from VIX; NDX from VXN
# when the prior day's VXN is held (Cboe posts it near 17:30, after the evening snapshot), else
# VIX scaled by the NDX/SPX 20-day realized-volatility ratio. The source is always named.
RANGE_RV_DAYS = 20
RANGE_SOURCES = ("vix", "vxn", "vix_scaled")


def realized_vol(closes: dict[dt.date, float], through: dt.date, n: int = RANGE_RV_DAYS) -> float | None:
    """Standard deviation of the last ``n`` daily log returns up to ``through``."""
    days = sorted(d for d in closes if d <= through)[-(n + 1):]
    if len(days) < n + 1:
        return None
    r = np.diff(np.log([closes[d] for d in days]))
    sd = float(np.std(r, ddof=1))
    return sd if math.isfinite(sd) and sd > 0 else None


def expected_range(
    index: str,
    prior: dt.date,
    vix: dict[dt.date, float],
    vxn: dict[dt.date, float],
    spx: dict[dt.date, float],
    ndx: dict[dt.date, float],
) -> dict[str, Any] | None:
    """The one-day move the volatility index implies for ``index`` after the close of ``prior``."""
    root = math.sqrt(252)
    if index == "ndx" and prior in vxn:
        return {"move": round(vxn[prior] / 100 / root, 6), "source": "vxn", "level": round(vxn[prior], 2)}
    if prior not in vix:
        return None
    if index == "spx":
        return {"move": round(vix[prior] / 100 / root, 6), "source": "vix", "level": round(vix[prior], 2)}
    rn, rs = realized_vol(ndx, prior), realized_vol(spx, prior)
    if rn is None or rs is None:
        return None
    ratio = rn / rs
    return {
        "move": round(vix[prior] / 100 / root * ratio, 6),
        "source": "vix_scaled",
        "level": round(vix[prior], 2),
        "ratio": round(ratio, 4),
    }


def estimated_weights(lake: "Lake", w: np.ndarray, t: int) -> dict[str, Any] | None:
    """The members on day ``t`` whose weight is not confirmed, and their weight together."""
    rows = [k for k in np.flatnonzero(w[:, t] > 0) if lake.symbol_on(int(k), t) in WEIGHTS_UNCONFIRMED]
    if not rows:
        return None
    return {"members": sorted(lake.symbol_on(int(k), t) for k in rows), "weight": round(float(w[rows, t].sum()), 4)}


#: Share classes of one company that the store's filings do not tie together.
SAME_COMPANY = (("GOOGL", "GOOG"),)

#: Estimated share counts in the share units of DATA_FROM (later splits are applied from
#: prices), each dated by the FILING that published it and in force from the day after, like a
#: filed count (the Mac traced every point to its filing on data.sec.gov, 2026-12-19; a count
#: dated as of its period end would be used weeks before anyone could read it). They stand in
#: where no usable count is filed: companies whose cover page gives each class apart (Alphabet,
#: Visa, Berkshire), foreign filers, unlisted classes, and the days before a member's first
#: filed count (AVGO, DD, NXPI, TEAM). Estimates, not filings: `check` and the feature
#: manifest report the weight that rests on them. Each point is (filing date, count, source):
#: the form and accession number of the filing it was read from (owner's review of PR 716; the
#: Mac's list estimated_counts_filings.csv, 2026-12-19), or why there is none. Each symbol's
#: first point comes from a filing before its first day as a member, so no estimate is carried
#: back (the feature manifest counts member_days_on_carried_back_estimates; should be none).
#: XOM and ENDP were dropped: their filed counts always stood.
ESTIMATED_COUNTS: dict[str, tuple[tuple[str, float, str], ...]] = {
    # Alphabet, all classes together (each class line takes the company's count; SAME_COMPANY
    # splits its value evenly), one 10-K per year (the 2015 10-Q before it); from 2022 in pre-split units (/20).
    "GOOGL": (
        ("2015-10-29", 687_725_164, "10-Q 0001652044-15-000005"),
        ("2016-02-11", 687_348_000, "10-K 0001652044-16-000012"),
        ("2017-02-03", 691_300_000, "10-K 0001652044-17-000008"),
        ("2018-02-06", 694_800_000, "10-K 0001652044-18-000007"),
        ("2019-02-05", 695_600_000, "10-K 0001652044-19-000004"),
        ("2020-02-04", 688_300_000, "10-K 0001652044-20-000008"),
        ("2021-02-03", 675_200_000, "10-K 0001652044-21-000010"),
        ("2022-02-02", 662_100_000, "10-K 0001652044-22-000019"),
        ("2023-02-03", 642_450_000, "10-K 0001652044-23-000016"),
        ("2024-01-31", 623_000_000, "10-K 0001652044-24-000022"),
        ("2025-02-05", 610_550_000, "10-K 0001652044-25-000014"),
        ("2026-02-05", 604_400_000, "10-K 0001652044-26-000018"),
    ),
    "GOOG": (
        ("2015-10-29", 687_725_164, "10-Q 0001652044-15-000005"),
        ("2016-02-11", 687_348_000, "10-K 0001652044-16-000012"),
        ("2017-02-03", 691_300_000, "10-K 0001652044-17-000008"),
        ("2018-02-06", 694_800_000, "10-K 0001652044-18-000007"),
        ("2019-02-05", 695_600_000, "10-K 0001652044-19-000004"),
        ("2020-02-04", 688_300_000, "10-K 0001652044-20-000008"),
        ("2021-02-03", 675_200_000, "10-K 0001652044-21-000010"),
        ("2022-02-02", 662_100_000, "10-K 0001652044-22-000019"),
        ("2023-02-03", 642_450_000, "10-K 0001652044-23-000016"),
        ("2024-01-31", 623_000_000, "10-K 0001652044-24-000022"),
        ("2025-02-05", 610_550_000, "10-K 0001652044-25-000014"),
        ("2026-02-05", 604_400_000, "10-K 0001652044-26-000018"),
    ),
    # Visa, Class A alone (the listed class), from the 10-Ks (the last from the April 2026 10-Q).
    # The member rebuild against the official S&P 500 close is a near tie between Class A and the
    # "as-converted" total (tracking error 2.455 against 2.459 bp, 2016-2026); Class A was chosen
    # by the owner's rule that the rebuild check decides (2026-12-19).
    "V": (
        ("2015-11-20", 1_950_000_000, "10-K 0001403161-15-000013"),
        ("2016-11-15", 1_871_000_000, "10-K 0001403161-16-000058"),
        ("2017-11-17", 1_818_000_000, "10-K 0001403161-17-000044"),
        ("2018-11-16", 1_759_798_000, "10-K 0001403161-18-000055; not re-found by text search"),
        ("2019-11-14", 1_718_000_000, "10-K 0001403161-19-000050"),
        ("2020-11-19", 1_683_000_000, "10-K 0001403161-20-000070"),
        ("2021-11-18", 1_677_000_000, "10-K 0001403161-21-000060"),
        ("2022-11-16", 1_635_000_000, "10-K 0001403161-22-000081"),
        ("2023-11-15", 1_594_000_000, "10-K 0001403161-23-000099"),
        ("2024-11-13", 1_733_000_000, "10-K 0001403161-24-000058"),
        ("2025-11-06", 1_687_630_000, "10-K 0001403161-25-000089"),
        ("2026-04-29", 1_659_710_000, "10-Q 0001403161-26-000079; text search finds 1,660m; exact cover figure not re-found"),
    ),
    # Berkshire, all classes as Class B (Class A-equivalent x 1,500), the first point the 2015
    # third quarter's weighted average.
    "BRK.B": (
        ("2015-11-06", 2_464_974_000, "10-Q 0001193125-15-370187"),
        ("2016-02-29", 2_465_089_500, "10-K 0001193125-16-483023"),
        ("2017-02-27", 2_466_481_500, "10-K 0001193125-17-056969"),
        ("2018-02-26", 2_467_269_000, "10-K 0001193125-18-057033"),
        ("2019-02-25", 2_461_393_500, "10-K 0001193125-19-048926"),
        ("2020-02-24", 2_437_437_000, "10-K 0001564590-20-005874"),
        ("2021-03-01", 2_315_940_000, "10-K 0001564590-21-009611"),
        ("2022-02-28", 2_216_143_500, "10-K 0001564590-22-007322"),
        ("2023-02-27", 2_189_599_500, "10-K 0000950170-23-004451"),
        ("2024-02-26", 2_162_224_500, "10-K 0000950170-24-019719"),
        ("2025-02-24", 2_157_334_500, "10-K 0000950170-25-025210"),
        ("2026-03-02", 2_157_334_500, "10-K 0001193125-26-083899"),
    ),
    # Constellation: Class A + B until 2022, Class A alone after Class B was retired; Class 1 (unlisted,
    # convertible) left out.
    "STZ": (
        ("2015-04-28", 194_743_958, "10-K 0000016918-15-000016"),
        ("2016-04-25", 199_766_177, "10-K 0000016918-16-000075"),
        ("2017-04-27", 194_792_925, "10-K 0000016918-17-000029"),
        ("2018-04-23", 191_384_390, "10-K 0000016918-18-000033"),
        ("2019-04-23", 190_200_097, "10-K 0000016918-19-000024"),
        ("2020-04-21", 191_146_053, "10-K 0000016918-20-000078"),
        ("2021-04-20", 193_413_998, "10-K 0000016918-21-000060"),
        ("2022-04-21", 185_968_752, "10-K 0000016918-22-000069"),
        ("2023-04-20", 183_231_968, "10-K 0000016918-23-000045"),
        ("2024-04-23", 182_952_680, "10-K 0000016918-24-000054"),
        ("2025-04-23", 177_993_028, "10-K 0000016918-25-000022"),
        ("2026-04-22", 172_172_544, "10-K 0000016918-26-000011"),
    ),
    # Erie: Class A alone, the listed class (Class B, 2,542 shares, left out), as for Visa.
    "ERIE": (
        ("2024-02-26", 46_189_068, "10-K 0000922621-24-000006"),
        ("2025-02-27", 46_189_068, "10-K 0000922621-25-000004"),
        ("2026-02-23", 46_189_068, "10-K 0001628280-26-010666"),
    ),
    "CNX": (
        ("2015-02-06", 230_264_992, "10-K 0001070412-15-000009"),
        ("2016-02-05", 229_054_236, "10-K 0001070412-16-000095"),
    ),
    # American depositary shares: PDD ordinary / 4 (2020-2023 filings the year's weighted average,
    # from 2024 the year-end count); BIDU (A + B) x 10, from 2021 / 8; AZN ordinary x 2; VOD ordinary / 10.
    "PDD": (
        ("2020-04-24", 1_156_819_598, "20-F 0001104659-20-051022"),
        ("2021-04-30", 1_192_085_825, "20-F 0001104659-21-058237"),
        ("2022-04-25", 1_253_162_834, "20-F 0001104659-22-049283"),
        ("2023-04-26", 1_264_385_031, "20-F 0001104659-23-049927"),
        ("2024-04-25", 1_375_872_787, "20-F 0001104659-24-051610"),
        ("2025-04-28", 1_392_146_462, "20-F 0001410578-25-000951"),
        ("2026-04-29", 1_423_396_462, "20-F 0001104659-26-050727"),
    ),
    "BIDU": (
        ("2015-03-27", 351_062_360, "20-F 0001193125-15-108009"),
        ("2016-04-08", 346_064_620, "20-F 0001193125-16-534644"),
        ("2017-03-31", 347_268_050, "20-F 0001193125-17-105041"),
        ("2018-03-15", 348_162_320, "20-F 0001193125-18-084050"),
        ("2019-03-15", 349_349_460, "20-F 0001193125-19-076779"),
        ("2020-03-13", 345_828_750, "20-F 0001193125-20-073092"),
        ("2021-03-09", 334_891_130, "20-F 0001193125-21-074038"),
        ("2022-03-28", 345_541_599, "20-F 0001193125-22-086036"),
    ),
    "AZN": (
        ("2022-01-04", 3_098_801_330, "6-K 0001654954-22-000091"),
        ("2022-02-22", 3_098_801_330, "20-F 0001104659-22-025720"),
        ("2024-02-20", 3_100_325_252, "20-F 0001104659-24-025553"),
        ("2025-02-18", 3_100_000_000, "20-F 0001104659-25-014750"),
    ),
    "VOD": (
        ("2015-06-08", 2_651_203_808, "20-F 0001104659-15-043811"),
        ("2016-06-10", 2_655_857_031, "20-F 0001104659-16-126489"),
        ("2017-08-11", 2_666_728_861, "6-K 0001104659-17-051177"),
        ("2018-06-08", 2_667_662_441, "20-F 0001104659-18-039071; the SEC filing list shows 0001104659-22-116238 for this date, same count"),
    ),
    # First Republic and Signature filed with the FDIC, not the SEC: no filing traced, so the
    # Phase 1 round estimates stay, dated at the lake's start (largest weights 0.09% and 0.05%).
    "FRC": (("2016-01-04", 1.6e8, "hand estimate (Phase 1): FDIC filer, no SEC filing"),),
    "SBNY": (("2016-01-04", 5.6e7, "hand estimate (Phase 1): FDIC filer, no SEC filing"),),
    # Foreign filers the company feed has no cover count for (reading 31): shares outstanding
    # from their annual reports (20-F, 40-F) and 6-K covers.
    "ARM": (
        ("2023-11-09", 1_025_234_000, "6-K 0001973239-23-000011"),
        ("2024-05-29", 1_040_330_000, "20-F 0001973239-24-000012"),
        ("2025-05-28", 1_056_514_000, "20-F 0001973239-25-000016"),
        ("2026-05-26", 1_064_055_000, "20-F 0001973239-26-000097"),
        ("2026-11-04", 1_070_000_000, "6-K 0001973239-26-000142"),
    ),
    "ASML": (
        ("2016-02-05", 427_987_000, "20-F 0000937966-16-000017"),
        ("2017-02-08", 429_941_000, "20-F 0000937966-17-000007"),
        ("2018-02-07", 427_394_000, "20-F 0000937966-18-000007"),
        ("2019-02-06", 421_098_000, "20-F 0000937966-19-000007"),
        ("2020-02-12", 419_811_000, "20-F 0000937966-20-000011"),
        ("2021-02-10", 416_514_000, "20-F 0000937966-21-000007"),
        ("2022-02-09", 402_602_000, "20-F 0000937966-22-000013"),
        ("2023-02-15", 394_589_000, "20-F 0000937966-23-000014"),
        ("2024-02-14", 393_422_000, "20-F 0000937966-24-000008"),
        ("2025-03-05", 393_284_000, "20-F 0000937966-25-000009"),
        ("2026-02-25", 385_418_000, "20-F 0001628280-26-011378"),
    ),
    # Coca-Cola Enterprises (CCE, the same line in the store) until the merger of 2016-05-28 from its
    # 10-Q/10-K covers; CCEP's 2016 count was published only beside the 2017 one (20-F filed
    # 2018-03-15), so the CCE count stands until then (CCEP was no member in between).
    "CCEP": (
        ("2015-10-29", 226_952_267, "10-Q 0001491675-15-000042"),
        ("2016-02-11", 227_338_239, "10-K 0001491675-16-000061"),
        ("2016-04-28", 227_938_514, "10-Q 0001491675-16-000077"),
        ("2018-03-15", 484_586_000, "20-F 0001650107-18-000022"),
        ("2019-03-14", 474_920_000, "20-F 0001650107-19-000025"),
        ("2020-03-16", 456_400_000, "20-F 0001650107-20-000024"),
        ("2021-03-12", 454_646_000, "20-F 0001650107-21-000022"),
        ("2022-03-15", 456_235_000, "20-F 0001650107-22-000021"),
        ("2023-03-17", 457_106_000, "20-F 0001650107-23-000019"),
        ("2024-03-15", 459_201_000, "20-F 0001650107-24-000025"),
        ("2025-03-21", 460_947_000, "20-F 0001650107-25-000039"),
        ("2026-03-13", 449_087_000, "20-F 0001650107-26-000029"),
    ),
    "FER": (
        ("2025-02-28", 721_807_000, "20-F 0001468522-25-000034"),
        ("2026-02-25", 720_626_000, "20-F 0001628280-26-011789"),
    ),
    "NBIS": (
        ("2025-04-30", 235_754_000, "20-F 0001558370-25-005991"),
        ("2026-04-30", 253_017_000, "20-F 0001104659-26-052948"),
    ),
    # 2021 from the 40-F cover; later years the year's weighted average (40-F). The March 2026
    # point had no filing behind it and was dropped.
    "TRI": (
        ("2022-03-10", 486_093_000, "40-F 0001193125-22-071339"),
        ("2023-03-08", 483_634_000, "40-F 0001193125-23-064643"),
        ("2024-03-07", 463_038_000, "40-F 0001193125-24-062308"),
        ("2025-03-06", 450_473_000, "40-F 0001193125-25-048443"),
        ("2026-03-05", 448_853_000, "40-F 0001193125-26-094222"),
    ),
    # Companies with an unlisted class: NDX weights the listed class alone (reading 31). Class A
    # shares from the 10-Q covers and the prospectuses (424B4).
    "SPCX": (
        ("2026-06-12", 7_463_530_243, "424B4 0001628280-26-042639"),
        ("2026-08-04", 7_696_293_669, "10-Q 0001628280-26-052535"),
        ("2026-10-22", 8_246_541_218, "10-Q 0001628280-26-066880"),
    ),
    "ANT": (
        ("2026-11-19", 7_730_103_996, "424B4 0001628280-26-074944"),
    ),
    "MDLN": (
        ("2026-11-04", 878_657_055, "10-Q 0002046386-26-000063"),
        ("2026-11-22", 898_277_583, "424B4 0001193125-26-468586; filed 2026-11-19, in force from the 2026-11-23 closing"),
    ),
    # Before the first filed count (owner's review of PR 710: members above 0.5% of an index left
    # without weight), from filings made before it. AVGO: Avago's 10-K count, then after the
    # Broadcom merger (closed 2016-02-01) the 8-K12B/A's count (the 8-K12B of 2016-02-02 gives the
    # 278m alone, so February is about 29% low). First filed count 2016-03-10.
    "AVGO": (
        ("2015-12-17", 276_489_575, "10-K 0001441634-15-000089"),
        ("2016-03-02", 390_000_000, "8-K12B/A 0001193125-16-489195; 278m exchanged + 112m issued"),
    ),
    # DowDuPont: Dow's count plus 1.2820 x DuPont's (ratio from the merger prospectus, 424B3
    # 0001193125-16-618361), dated by the later of the two 10-Qs, so the count is in force on the
    # first session (2017-09-01, whose weight reads the prior day's count; the line has no prices
    # before it). First filed count 2017-11-06.
    "DD": (
        ("2017-07-27", 2_335_972_222, "10-Q+10-Q 0000029915-17-000035+0000030554-17-000035; Dow + 1.2820 x DuPont, filed 07-27 and 07-25"),
    ),
    # 20-F cover counts less treasury shares; 2015-12-07 is the Freescale merger (ratio from 424B3
    # 0001193125-15-209237); 2018-11-01 less the third quarter's buy-back (6-K). First filed count 2019-10-29.
    "NXPI": (
        ("2015-12-07", 342_200_352, "20-F+10-Q 0001193125-15-080293+0001392522-15-000020; NXP less treasury + 0.3521 x Freescale; dated for the merger"),
        ("2016-02-26", 342_003_880, "20-F 0001193125-16-481954"),
        ("2017-03-03", 335_392_882, "20-F 0001193125-17-068664"),
        ("2018-04-11", 342_924_392, "20-F 0001193125-18-114230"),
        ("2018-11-01", 293_900_000, "20-F+6-K 0001193125-18-114230+0001193125-18-314691; prior count less 49.0m bought back"),
        ("2019-03-01", 292_789_698, "20-F 0001564590-19-005657"),
    ),
    # Class A + B: the year's weighted average (20-F), 2021 the cover counts. First count in the store 2022-11-04.
    "TEAM": (
        ("2020-08-14", 244_844_000, "20-F 0001650372-20-000030"),
        ("2021-08-13", 251_917_414, "20-F 0001650372-21-000028"),
        ("2022-08-19", 253_312_000, "20-F 0001650372-22-000060"),
    ),
}
#: Estimates that stand only before a member's first filed count: never carried back before
#: their own first filing, and never used once a count is filed.
BEFORE_FIRST_COUNT = frozenset({"AVGO", "DD", "NXPI", "TEAM"})
#: These always use the estimate, whatever is filed (class-only cover pages, ADR filers).
ALWAYS_ESTIMATED = frozenset({"GOOGL", "GOOG", "V", "BRK.B", "CNX", "PDD", "BIDU", "AZN", "VOD", "SPCX", "ANT", "MDLN"})

#: Where a member's share count on a day comes from.
SRC_NONE, SRC_FILED, SRC_ESTIMATE, SRC_BACKFILLED, SRC_WEIGHTED, SRC_STALE = 0, 1, 2, 3, 4, 5
SOURCE_NAMES = (
    ("filed", SRC_FILED),
    ("weighted", SRC_WEIGHTED),
    ("stale", SRC_STALE),
    ("estimate", SRC_ESTIMATE),
    ("backfilled", SRC_BACKFILLED),
    ("none", SRC_NONE),
)


def emit(**fields: object) -> None:
    print(json.dumps(fields, default=str), flush=True)


# ---------------------------------------------------------------------------
# Splits and share counts


def split_factor(adjusted: np.ndarray, raw: np.ndarray) -> np.ndarray:
    """Cumulative split factor per day from jumps in adjusted/raw price (1 before any split)."""
    fac = adjusted / raw
    ok = np.flatnonzero(np.isfinite(fac) & (fac > 0))
    step = np.ones(len(adjusted))
    for a, b in zip(ok[:-1], ok[1:]):
        j = fac[b] / fac[a]
        if j > SPLIT_JUMP[1] or j < SPLIT_JUMP[0]:
            q = min(SPLIT_RATIOS, key=lambda x: abs(math.log(x / j)))
            if abs(math.log(q / j)) < SPLIT_TOLERANCE:
                step[b] = q
    return np.cumprod(step)


def live_split(ratio: float) -> float:
    """What a pre-market price says about a split taking effect today, before the day's adjusted
    close settles it (readings 28 and 31). At least halved or doubled and within tolerance of a
    common ratio: that ratio, and the prior close is put in today's units. Near two thirds of the
    prior close: NaN, unclear, and the caller leaves the price out. Anything else: 1.0, a move."""
    if not np.isfinite(ratio) or ratio <= 0 or SPLIT_JUMP[0] <= ratio <= SPLIT_JUMP[1]:
        return 1.0
    q = min(LIVE_SPLIT_RATIOS, key=lambda x: abs(math.log(x / ratio)))
    if abs(math.log(q / ratio)) < SPLIT_TOLERANCE:
        return q
    if any(abs(math.log(u / ratio)) < SPLIT_TOLERANCE for u in LIVE_SPLIT_UNCLEAR):
        return float("nan")
    return 1.0


@dataclass
class Count:
    """One filed share count: the day it was filed, the day it is as of, and the count."""

    filed: np.datetime64
    as_of: np.datetime64
    shares: float


def _at(days: np.ndarray, d: np.datetime64) -> int:
    """The last day on or before ``d`` (clamped into the grid)."""
    return min(max(int(np.searchsorted(days, d, side="right")) - 1, 0), len(days) - 1)


def _after(days: np.ndarray, d: np.datetime64) -> int:
    """The first day after ``d``."""
    return int(np.searchsorted(days, d, side="right"))


def clean_counts(
    counts: Iterable[Count],
    days: np.ndarray,
    cum: np.ndarray,
    ratio: float = 1.0,
    confirm: list[tuple[np.datetime64, float]] | None = None,
) -> tuple[list[tuple[np.datetime64, float]], list[Count]]:
    """Filed counts on one share basis (the units of the grid's first day), outliers removed.

    A count far from its neighbours that a split of this stock brings back in line was
    filed on the other side of that split and is converted; one still 1.8 times off is
    rejected (a real jump that large comes back with the next filing, which confirms it),
    unless a count in ``confirm`` (as-of day, shares on the same basis: the weighted-average
    counts) around its date shows the same level.
    Returns (filed day, shares) oldest first, and the rejected counts.
    """
    newest: list[Count] = []
    latest = None
    for c in sorted(counts, key=lambda c: (c.filed, c.as_of)):
        # Only a filing's newest period: later filings also restate older ones.
        if latest is None or c.as_of > latest:
            newest.append(c)
            latest = c.as_of
    series = [(c, c.shares / cum[_at(days, c.as_of)] * ratio) for c in newest]
    values = np.array([v for _, v in series])
    splits = [q for q in np.unique(np.r_[1.0, cum[1:] / cum[:-1]]) if q != 1.0]
    kept: list[tuple[np.datetime64, float]] = []
    rejected: list[Count] = []
    for n, (c, v) in enumerate(series):
        around = [np.median(values[max(0, n - 4) : n + 5]), np.median(values[max(0, n - 2) : n + 1])]
        # The newest count has no later one to back it: it is held against the earlier ones alone,
        # so a wild newest count (the one live weights would use) cannot vouch for itself.
        if n + 1 < len(values) or n == 0:
            around.append(np.median(values[n : n + 3]))

        def near(x: float) -> float:
            return min(abs(math.log(x / q)) for q in around)

        other = min([v] + [v * q for q in splits] + [v / q for q in splits], key=near)
        if near(v) > math.log(1.5) and near(other) < math.log(1.2):
            v = other
        if near(v) > math.log(COUNT_REJECT):
            lo, hi = (c.as_of + np.timedelta64(d, "D") for d in CONFIRM_DAYS)
            backed = any(lo <= at <= hi and abs(math.log(v / w)) < math.log(CONFIRM_NEAR) for at, w in confirm or [] if w > 0)
            if not backed:
                rejected.append(c)
                continue
        kept.append((c.filed, v))
    return kept, rejected


def estimate_path(symbol: str, days: np.ndarray, carry_back: bool = True) -> np.ndarray | None:
    """The dated estimate for a symbol on the day grid, step-wise: a point is in force from the
    day after its filing until the next (owner's review of PR 710; the Mac's filing dates,
    2026-12-19), never a line towards a later point. Before the first filing the first point
    stands when ``carry_back`` (the estimate is the symbol's only count; at most weeks into 2016
    for the ones whose first filing came after the lake's start), else the days are empty."""
    points = sorted(ESTIMATED_COUNTS.get(symbol) or ())
    if not points:
        return None
    x = np.array([np.datetime64(d, "D") for d, *_ in points]).astype("int64")
    y = np.array([v for _, v, *_ in points], dtype=float)
    k = np.searchsorted(x, days.astype("datetime64[D]").astype("int64"), side="left") - 1
    out = y[np.clip(k, 0, None)]
    if not carry_back:
        out = np.where(k >= 0, out, np.nan)
    return out


def _in_force(rows: list[tuple[np.datetime64, float]], days: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The newest count in force per day (from the day after its filing) and its age in calendar days."""
    T = len(days)
    day_no = days.astype("datetime64[D]").astype("int64").astype(float)
    v = np.full(T, np.nan)
    age = np.full(T, np.inf)
    for filed, shares in rows:
        k = _after(days, filed)
        v[k:] = shares
        age[k:] = day_no[k:] - float(filed.astype("datetime64[D]").astype("int64"))
    return v, age


def share_path(
    symbol: str,
    counts: list[Count],
    days: np.ndarray,
    cum: np.ndarray,
    weighted: list[Count] | None = None,
) -> tuple[np.ndarray, np.ndarray, list[Count]]:
    """Shares outstanding per day (today's units), where each came from, and the rejected counts.

    A filed count is used from the day after it was filed, for at most 400 days. When
    the newest filed count is older (a cover page that lists each class apart reaches
    the store once or never), the newest weighted-average count stands in (source
    "weighted"); when that is too old as well, the more recent of the two is kept and
    marked "stale". Before a company's first count its first one is carried back (not
    point in time: source "backfilled"), except where a dated estimate from earlier filings
    stands (``BEFORE_FIRST_COUNT``: source "estimate").
    """
    T = len(days)
    weighted = weighted or []
    estimate = estimate_path(symbol, days, carry_back=symbol not in BEFORE_FIRST_COUNT)
    if estimate is not None and symbol not in BEFORE_FIRST_COUNT and (symbol in ALWAYS_ESTIMATED or not (counts or weighted)):
        return estimate * cum, np.full(T, SRC_ESTIMATE), []
    ratio = ADR_RATIO.get(symbol, 1.0)
    confirm = [(c.as_of, c.shares / cum[_at(days, c.as_of)] * ratio) for c in weighted]
    kept, rejected = clean_counts(counts, days, cum, ratio, confirm)
    kept_weighted, _ = clean_counts(weighted, days, cum, ratio)
    fv, fa = _in_force(kept, days)
    wv, wa = _in_force(kept_weighted, days)
    fresh_f, fresh_w = fa <= COUNT_MAX_AGE_DAYS, wa <= COUNT_MAX_AGE_DAYS
    v = np.where(fresh_f, fv, np.where(fresh_w, wv, np.where(fa <= wa, fv, wv)))
    src = np.where(fresh_f, SRC_FILED, np.where(fresh_w, SRC_WEIGHTED, np.where(np.isfinite(v), SRC_STALE, SRC_NONE)))
    have = np.flatnonzero(np.isfinite(v))
    if len(have):
        v[: have[0]] = v[have[0]]
        src[: have[0]] = SRC_BACKFILLED
        if estimate is not None and symbol in BEFORE_FIRST_COUNT:
            # Before the first filed count, a dated estimate from earlier filings where there is one.
            use = (np.arange(T) < have[0]) & np.isfinite(estimate)
            v[use] = estimate[use]
            src[use] = SRC_ESTIMATE
    elif estimate is not None:
        return estimate * cum, np.full(T, SRC_ESTIMATE), rejected
    return v * cum, src, rejected


# ---------------------------------------------------------------------------
# Weights


def member_returns(C: np.ndarray, R: np.ndarray) -> np.ndarray:
    """Each instrument's price return per day: raw closes, adjusted on split and spin-off days."""
    P = np.zeros(C.shape)
    with np.errstate(divide="ignore", invalid="ignore"):
        ra = C[:, 1:] / C[:, :-1] - 1
        rr = R[:, 1:] / R[:, :-1] - 1
        P[:, 1:] = np.where(np.abs(rr - ra) > ADJUSTED_RETURN_GAP, ra, rr)
    return np.nan_to_num(P)


def base_caps(
    SH: np.ndarray, R: np.ndarray, M: np.ndarray, company: np.ndarray, priced_today: bool = True, prior_only: bool = False
) -> np.ndarray:
    """Market value per member per day from the prior close: shares(t-1) x raw close(t-1).

    A member counts on day t when it is a member and has a close on t-1 (and on t, unless
    ``priced_today`` is False for a last column that is still to trade; ``prior_only`` reads
    every column that way, so a day's weights never depend on that day's own prices, as the
    Phase 2 features need). Share classes of one company that are both members split the
    company's value evenly.
    """
    N, T = R.shape
    m = np.zeros((N, T), bool)
    prior = np.isfinite(R[:, :-1])
    m[:, 1:] = M[:, 1:] & prior & (True if prior_only else np.isfinite(R[:, 1:]))
    if not priced_today:
        m[:, -1] = M[:, -1] & prior[:, -1]
    cap = np.zeros((N, T))
    cap[:, 1:] = np.nan_to_num(SH[:, :-1] * R[:, :-1]) * m[:, 1:]
    for c in np.unique(company):
        rows = np.flatnonzero(company == c)
        if len(rows) > 1:
            n = m[rows].sum(0)
            cap[rows] = np.where(n > 1, cap[rows] / np.maximum(n, 1), cap[rows])
    return cap


def _spread(q: np.ndarray, fixed: np.ndarray, total: float = 1.0) -> np.ndarray:
    """Scales the weights that are not fixed so that everything adds up to ``total``."""
    free = ~fixed & (q > 0)
    q = q.copy()
    if free.any():
        q[free] *= (total - q[fixed].sum()) / q[free].sum()
    return q


def _by_company(x: np.ndarray, company: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    _, inv = np.unique(company, return_inverse=True)
    return np.bincount(inv, x), inv


def ndx_limits_broken(x: np.ndarray, company: np.ndarray) -> bool:
    q, _ = _by_company(x, company)
    return bool(q.max() > 0.24 or q[q > 0.045].sum() > 0.48)


def ndx_company_step(x: np.ndarray, company: np.ndarray) -> np.ndarray:
    """Nasdaq-100 company-level step: above 24% to 20%; companies above 4.5% to 40% together.

    Smaller companies are capped at the smallest of the large ones so rank order holds.
    """
    q, inv = _by_company(x, company)
    q0 = q.copy()
    for _ in range(20):
        changed = False
        if q.max() > 0.24 + 1e-12:
            fixed = np.zeros(len(q), bool)
            for _ in range(20):
                over = (q > 0.20 + 1e-12) & ~fixed
                if not over.any():
                    break
                fixed |= over
                q[over] = 0.20
                q = _spread(q, fixed)
            changed = True
        big = q > 0.045
        if q[big].sum() > 0.48 + 1e-12:
            q[big] *= 0.40 / q[big].sum()
            fixed = big.copy()
            q = _spread(q, fixed)
            limit = q[big].min()
            for _ in range(50):
                over = (q > limit + 1e-12) & ~fixed
                if not over.any():
                    break
                q[over] = limit
                fixed |= over
                q = _spread(q, fixed)
            changed = True
        if not changed:
            break
    return x * (q / np.where(q0 > 0, q0, 1))[inv]


def ndx_security_step(y: np.ndarray) -> np.ndarray:
    """December's security-level step: above 15% to 14%; the five largest to 38.5% together,
    every other security at most the lesser of 4.4% and the fifth largest."""
    y = y.copy()
    if y.max() > 0.15:
        fixed = np.zeros(len(y), bool)
        for _ in range(50):
            over = (y > 0.14 + 1e-12) & ~fixed
            if not over.any():
                break
            y[over] = 0.14
            fixed |= over
            y = _spread(y, fixed)
    top = np.argsort(-y)[:5]
    if y[top].sum() > 0.40:
        y[top] *= 0.385 / y[top].sum()
        fixed = np.zeros(len(y), bool)
        fixed[top] = True
        y = _spread(y, fixed)
        limit = min(0.044, y[top].min())
        for _ in range(50):
            over = (y > limit + 1e-12) & ~fixed
            if not over.any():
                break
            y[over] = limit
            fixed |= over
            y = _spread(y, fixed)
    return y


def third_friday(year: int, month: int) -> dt.date:
    d = dt.date(year, month, 15)
    return d + dt.timedelta((4 - d.weekday()) % 7)


#: The special rebalance of July 2023: effective day and the day its shares are as of.
NDX_SPECIAL = (dt.date(2023, 7, 24), dt.date(2023, 7, 3))


def ndx_events(days: list[dt.date]) -> dict[int, tuple[bool, int]]:
    """Day index -> (December?, index of the prior month-end the weights are taken at).

    A quarterly rebalance takes effect on the first trading day after the third Friday of
    March, June, September and December, on values as of the month-end before.
    """
    events: dict[int, tuple[bool, int]] = {}
    for year in range(days[0].year - 1, days[-1].year + 1):
        for month in (3, 6, 9, 12):
            friday = third_friday(year, month)
            t = next((k for k, d in enumerate(days) if d > friday), None)
            if not t:
                continue
            before = [k for k, d in enumerate(days) if d < dt.date(year, month, 1)]
            ref = before[-1] if before else t
            events[t] = (month == 12, ref if ref > 0 else t)
    if NDX_SPECIAL[0] in days and NDX_SPECIAL[1] in days:
        events[days.index(NDX_SPECIAL[0])] = (False, days.index(NDX_SPECIAL[1]))
    # The grid's first day starts from a full December rebalance.
    events.setdefault(1, (True, 1))
    return events


def ndx_weights(cap: np.ndarray, company: np.ndarray, days: list[dt.date]) -> np.ndarray:
    """NDX weights per day under reading 17: capped at each rebalance, drifting with price between."""
    N, T = cap.shape
    events = ndx_events(days)
    special = days.index(NDX_SPECIAL[0]) if NDX_SPECIAL[0] in days else -1
    w = np.zeros((N, T))
    mult = np.ones(N)
    for t in range(1, T):
        if t in events and cap[:, t].sum() > 0:
            december, ref = events[t]
            live = cap[:, t] > 0
            raw = np.where(live, np.where(cap[:, ref] > 0, cap[:, ref], cap[:, t]), 0.0)
            # Quarterly: the earlier adjustments are kept. December starts from uncapped values.
            x = raw * (1.0 if december else mult)
            x = x / x.sum()
            y = x
            if december or t == special or ndx_limits_broken(x, company):
                y = ndx_company_step(x, company)
            if december:
                y = ndx_security_step(y)
            mult = np.where(live, y / np.where(raw > 0, raw, 1), 0.0)
            mult = np.where(live, mult, np.median(mult[live]))
        w[:, t] = cap[:, t] * mult
    return w / w.sum(0).clip(1e-9)


def spx_weights(cap: np.ndarray) -> np.ndarray:
    return cap / cap.sum(0).clip(1e-9)


# ---------------------------------------------------------------------------
# The store


@dataclass
class Lake:
    """What the rebuild reads, on one day grid (instruments x days)."""

    days: np.ndarray  # datetime64[D]
    ids: list[str]
    symbol: list[str]  # latest membership symbol per instrument
    O: np.ndarray  # adjusted open
    C: np.ndarray  # adjusted close
    R: np.ndarray  # raw close
    member: dict[str, np.ndarray]  # index -> bool (instruments x days)
    company: np.ndarray  # company label per instrument
    SH: np.ndarray  # shares per day
    SRC: np.ndarray  # where each day's share count comes from
    rejected: list[tuple[str, str, float]] = field(default_factory=list)
    #: (instrument row, day index) -> the symbol the member traded under that day.
    symbol_on: Callable[[int, int], str] = lambda k, t: ""

    @property
    def dates(self) -> list[dt.date]:
        return [d.astype(object) for d in self.days]


def companies(ids: list[str], symbol: list[str], accessions: dict[str, set[str]]) -> np.ndarray:
    """A company label per instrument: instruments named in the same filing are one company."""
    parent = list(range(len(ids)))

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    owner: dict[str, int] = {}
    for k, iid in enumerate(ids):
        for acc in accessions.get(iid, ()):
            if acc in owner:
                parent[find(k)] = find(owner[acc])
            else:
                owner[acc] = k
    row = {s: k for k, s in enumerate(symbol)}
    for group in SAME_COMPANY:
        rows = [row[s] for s in group if s in row]
        for k in rows[1:]:
            parent[find(k)] = find(rows[0])
    return np.array([find(k) for k in range(len(ids))])


def build_lake(
    days: np.ndarray,
    ids: list[str],
    symbol: list[str],
    O: np.ndarray,
    C: np.ndarray,
    R: np.ndarray,
    member: dict[str, np.ndarray],
    counts: dict[str, list[tuple[np.datetime64, np.datetime64, float, str]]],
    symbol_on: Callable[[int, int], str] | None = None,
    weighted: dict[str, list[tuple[np.datetime64, np.datetime64, float, str]]] | None = None,
) -> Lake:
    """Share paths and companies on top of prices and membership."""
    N, T = R.shape
    SH = np.full((N, T), np.nan)
    SRC = np.zeros((N, T), int)
    rejected: list[tuple[str, str, float]] = []
    weighted = weighted or {}
    for k, iid in enumerate(ids):
        cum = split_factor(C[k], R[k])
        rows = [Count(f, e, v) for f, e, v, _ in counts.get(iid, [])]
        averages = [Count(f, e, v) for f, e, v, _ in weighted.get(iid, [])]
        SH[k], SRC[k], bad = share_path(symbol[k], rows, days, cum, averages)
        rejected += [(symbol[k], str(c.filed), c.shares) for c in bad]
    filings: dict[str, set[str]] = defaultdict(set)
    for table in (counts, weighted):
        for i, rows in table.items():
            filings[i] |= {a for *_, a in rows}
    company = companies(ids, symbol, filings)
    return Lake(days, ids, symbol, O, C, R, member, company, SH, SRC, rejected, symbol_on or (lambda k, t: symbol[k]))


def weights(lake: Lake, index: str, priced_today: bool = True, prior_only: bool = False) -> np.ndarray:
    """The index's member weights per day (columns sum to 1 where there are members)."""
    cap = base_caps(lake.SH, lake.R, lake.member[index], lake.company, priced_today, prior_only)
    if index != "ndx":
        return spx_weights(cap)
    cap = cap.copy()
    for s, share in NDX_US_LISTED_SHARE.items():
        if s in lake.symbol:
            cap[lake.symbol.index(s)] *= share
    for s, limit in low_float_limits(lake).items():
        k = lake.symbol.index(s)
        cap[k, 1:] = np.minimum(cap[k, 1:], np.nan_to_num(limit[1:] * lake.R[k, :-1], nan=0.0, posinf=np.inf))
    return ndx_weights(cap, lake.company, lake.dates)


def low_float_limits(lake: Lake) -> dict[str, np.ndarray]:
    """Per low-float member: the most shares NDX weights it on each day (infinite before the rule reaches it)."""
    out: dict[str, np.ndarray] = {}
    dates = lake.dates
    for s, steps in NDX_LOW_FLOAT.items():
        if s not in lake.symbol:
            continue
        limit = np.full(len(dates), np.inf)
        for start, free in steps:
            first = dt.date.fromisoformat(start)
            limit[[d >= first for d in dates]] = NDX_FLOAT_MULTIPLE * free
        out[s] = limit
    return out


def outlook_bars(conn: Any, ids: list[str], columns: tuple[str, ...], through: str | None = None) -> list[tuple[Any, ...]]:
    """The outlook's daily bars from DATA_FROM (through ``through``), as lab.bar rows.

    The live runs read the source ``lab.outlook_source`` settled for the run. The research on their
    lake reads lab.bar whatever ``bar_source`` says; only ``outlook_bar_source: market_store``
    (lab.bars settings, default lab) moves it to the market store, read as ``live`` (N819)."""
    from lab import bars as lb  # noqa: PLC0415
    from lab import outlook_source

    run = outlook_source.current()
    if run is not None and run.source == "market_store":
        return run.rows(ids, columns, through)
    settings = lb.load_settings() if run is None else None
    if settings is not None and settings.source_for("outlook") == "market_store":
        source, store_conn = lb.open_source("outlook", conn, settings)
        try:
            end = through or lb.sources.ny_today()
            return lb.read_lab_shape(source, "live", lb.lab_refs(conn, ids), DATA_FROM, end, columns,
                                     grant=lb.live_grant(settings.outlook_bar_source))
        finally:
            if store_conn is not None:
                store_conn.close()
    where = "and day <= %s::date" if through else ""
    args: tuple[Any, ...] = (ids, DATA_FROM, through) if through else (ids, DATA_FROM)
    return conn.execute(
        f"select instrument_id::text, {', '.join(columns)} from lab.bar "
        f"where bar_size = '1d' and instrument_id = any(%s::text[]::uuid[]) and day >= %s::date {where}",
        args,
    ).fetchall()


def load_lake(conn: Any, through: str | None = None, next_day: dt.date | None = None,
              correct: Callable[..., None] | None = None) -> Lake:
    """Members' daily bars, membership and filed share counts from the companion's store.

    ``next_day`` adds one last column without prices for a session still to trade (after
    ``through``), so its membership and prior-close weights can be worked out (the live run).
    ``correct`` (``lab.outlook_corrected``, ``lab.outlook_inputs``) may change the arrays read, before the
    share counts are carried along them; nothing is written back.
    """
    groups = list(INDEXES.values())
    mem = conn.execute(
        "select group_id, symbol, instrument_id::text, from_date, to_date from lab.membership "
        "where group_id = any(%s) and instrument_id is not null",
        (groups,),
    ).fetchall()
    ids = sorted({m[2] for m in mem})
    rows = outlook_bars(conn, ids, ("day", "open", "close", "close_raw"), through)
    grid = sorted({r[1] for r in rows} | ({next_day} if next_day else set()))
    days = np.array(grid, dtype="datetime64[D]")
    dx = {d: k for k, d in enumerate(grid)}
    ix = {i: k for k, i in enumerate(ids)}
    N, T = len(ids), len(grid)
    O, C, R = (np.full((N, T), np.nan) for _ in range(3))
    for i, d, o, c, raw in rows:
        k, t = ix[i], dx[d]
        O[k, t], C[k, t] = float(o), float(c)
        if raw is not None:
            R[k, t] = float(raw)
    member = {index: np.zeros((N, T), bool) for index in INDEXES}
    spans: dict[int, list[tuple[np.datetime64, np.datetime64 | None, str]]] = defaultdict(list)
    latest: dict[int, tuple[dt.date, str]] = {}
    for g, s, i, a, b in mem:
        k = ix[i]
        on = (days >= np.datetime64(a)) & ((days < np.datetime64(b)) if b else True)
        for index, group in INDEXES.items():
            if g == group:
                member[index][k] |= on
        spans[k].append((np.datetime64(a), np.datetime64(b) if b else None, s))
        if k not in latest or a > latest[k][0]:
            latest[k] = (a, s)
    symbol = [latest[k][1] for k in range(N)]

    def symbol_on(k: int, t: int) -> str:
        d = days[t]
        for a, b, s in spans[k]:
            if a <= d and (b is None or d < b):
                return s
        return symbol[k]

    if correct is not None:
        correct(days, O, C, R, member, symbol_on, spans)
    counts: dict[str, list[tuple[np.datetime64, np.datetime64, float, str]]] = defaultdict(list)
    for i, acc, end, filed, shares in conn.execute(
        "select instrument_id::text, accession, period_end, "
        "(available_from at time zone 'America/New_York')::date, shares from lab.share_count "
        "where share_check <> 'off_diluted' and shares >= %s and instrument_id = any(%s::text[]::uuid[])",
        (MIN_COUNT, ids),
    ).fetchall():
        counts[i].append((np.datetime64(filed), np.datetime64(end), float(shares), acc))
    weighted: dict[str, list[tuple[np.datetime64, np.datetime64, float, str]]] = defaultdict(list)
    # A store filled before the weighted-average counts existed has no such table yet.
    if conn.execute("select to_regclass('lab.share_weighted')").fetchone()[0]:
        for i, acc, end, filed, shares in conn.execute(
            "select instrument_id::text, accession, period_end, "
            "(available_from at time zone 'America/New_York')::date, shares from lab.share_weighted "
            "where shares >= %s and instrument_id = any(%s::text[]::uuid[])",
            (MIN_COUNT, ids),
        ).fetchall():
            weighted[i].append((np.datetime64(filed), np.datetime64(end), float(shares), acc))
    emit(
        stage="lake",
        instruments=N,
        days=T,
        bars=len(rows),
        counts=sum(len(v) for v in counts.values()),
        weighted_counts=sum(len(v) for v in weighted.values()),
    )
    return build_lake(days, ids, symbol, O, C, R, member, counts, symbol_on, weighted)


QUOTE_SOURCE = "quote"  # a close held from the app's index quote until the publisher's file carries the day


# FRED's bond-market series keep their own calendar (bond_holiday); every other series is a
# stock-market close and has no value on a day the NYSE was closed.
BOND_SERIES = frozenset({"baa10y", "t10y2y"})
NYSE_CALENDAR_FROM = dt.date(2016, 1, 1)  # the rule-based calendar is trusted from the lake's start
#: Holidays before 2016 on which the Nasdaq-100 file still has a row, repeating the prior close
#: (Mac, 2026-12-19): the NYSE was closed, so the rows are left out like a weekend row.
CLOSED_BEFORE_2016 = frozenset({dt.date(1998, 7, 3), dt.date(2001, 1, 1)})
#: Sessions before 2016 with no S&P 500 close in its file: 1999-12-31 has the Nasdaq-100 alone
#: (no VIX either). Before 2016 the sessions are the S&P 500 file's weekdays plus these, so a
#: weekday with a Nasdaq-100 row alone is not taken as a session unless named here.
SESSIONS_WITHOUT_SPX_BEFORE_2016 = frozenset({dt.date(1999, 12, 31)})


def closed_day(d: dt.date) -> bool:
    """A day with no NYSE session: every weekend, and from 2016 the NYSE calendar's holidays.
    Before 2016 the calendar rules are not trusted (Martin Luther King Day before 1998, the
    closures of 2001-09-11..14, 2012-10-29/30 and others), so only weekends and the holiday rows
    the Mac found (``CLOSED_BEFORE_2016``) count there, and the S&P 500 file's own weekdays say
    which days were sessions (owner's review of PR 714)."""
    if d.weekday() >= 5:
        return True
    if d < NYSE_CALENDAR_FROM:
        return d in CLOSED_BEFORE_2016
    # Imported here: outlook_features imports this module.
    from lab.outlook_features import is_session

    return not is_session(d)


def load_series(
    conn: Any, names: Iterable[str], quotes: bool = False, closed: dict[str, list[dt.date]] | None = None
) -> dict[str, dict[dt.date, float]]:
    """The daily series as held. A day held only from the app's quote (reading 29) is left out
    unless ``quotes`` is set: research and outcomes read the publishers' rows alone.

    A stock-market series' row dated on a day the NYSE was closed (``closed_day``) is left out
    here, at the source, for every reader: Cboe's SPX file held Sunday 2026-12-06, a copy of
    Friday's close, which the live prior-close table and the baselines' history would otherwise
    read as a flat (so down) session. Such rows are added to ``closed`` when given, for the
    manifest."""
    out: dict[str, dict[dt.date, float]] = {n: {} for n in names}
    for s, d, v, source in conn.execute("select series, day, value, source from lab.index_series where series = any(%s)", (list(out),)).fetchall():
        if not (quotes or source != QUOTE_SOURCE):
            continue
        if s not in BOND_SERIES and closed_day(d):
            if closed is not None:
                closed.setdefault(s, []).append(d)
            continue
        out[s][d] = float(v)
    if closed is not None:
        for k in closed:
            closed[k] = sorted(set(closed[k]))
    return out


def load_quote_days(conn: Any, names: Iterable[str]) -> dict[str, set[dt.date]]:
    """Per series, the days whose value is still the app's quote."""
    out: dict[str, set[dt.date]] = {n: set() for n in names}
    for s, d in conn.execute("select series, day from lab.index_series where series = any(%s) and source = %s", (list(out), QUOTE_SOURCE)).fetchall():
        out[s].add(d)
    return out


def load_premarket(conn: Any, through: str | None = None, only: str | None = None) -> dict[dt.date, dict[str, tuple[int, float | None, float | None]]]:
    """Per day and symbol: pre-market bars by 09:05, the last pre-market price, the 09:35 price.
    ``only`` reads one day (a live run that fits nothing needs no more)."""
    where, args = ("where day = %s::date", (only,)) if only else ("where day <= %s::date", (through,)) if through else ("", ())
    by: dict[dt.date, dict[str, tuple[int, float | None, float | None]]] = defaultdict(dict)
    for d, s, bars, last, c35 in conn.execute(
        f"select day, symbol, pre_bars, pre_last, close_0935 from lab.premarket {where}", args
    ).fetchall():
        by[d][s] = (int(bars), None if last is None else float(last), None if c35 is None else float(c35))
    return by


def load_afterhours(
    conn: Any, through: str | None = None, only: str | None = None, since: str | None = None
) -> dict[dt.date, dict[str, tuple[int, float | None, int]]]:
    """Per day and symbol: the members' after-hours trading on that day from 16:05 to 20:00
    (13:05 on half days), outlook-model 4 section 2a: bars, the last price by 20:00 and the
    number of trades. A store without the table (not fetched yet) gives nothing, so the
    after-hours columns stay empty, never zero."""
    if not conn.execute("select to_regclass('lab.afterhours_day') is not null").fetchone()[0]:
        return {}
    where, args = ("and d.day = %s::date", (only,)) if only else ("and d.day <= %s::date", (through,)) if through else ("", ())
    if since:
        where, args = f"{where} and d.day >= %s::date", (*args, since)
    # Only days whose fetch finished with some member trading count as held: a day never fetched,
    # or fetched while the bar source was down, gives empty columns, never 0% coverage.
    by: dict[dt.date, dict[str, tuple[int, float | None, int]]] = {}
    for (d,) in conn.execute(f"select d.day from lab.afterhours_day d where d.with_bars > 0 {where}", args).fetchall():
        by[d] = {}
    # An unconfirmed large move (more than 10% from the close, no release by 21:25, fewer than two
    # bars beyond 10%; owner, 2026-12-19) traded, so it counts in the coverage, but its price is not
    # read as a move: the last price is given as None. Stores from before the column read none.
    has_flag = conn.execute(
        "select count(*) from information_schema.columns where table_schema = 'lab'"
        " and table_name = 'afterhours' and column_name = 'ah_unconfirmed'"
    ).fetchone()[0]
    flag = "a.ah_unconfirmed" if has_flag else "false"
    for d, s, bars, last, trades, unconfirmed in conn.execute(
        f"select a.day, a.symbol, a.ah_bars, a.ah_last, a.ah_trades, {flag} from lab.afterhours a"
        f" join lab.afterhours_day d on d.day = a.day where d.with_bars > 0 {where}",
        args,
    ).fetchall():
        by[d][s] = (int(bars), None if last is None or unconfirmed else float(last), int(trades))
    return by


def load_vx(conn: Any, through: str | None = None) -> dict[dt.date, dict[dt.date, float]]:
    """Per settlement day, every monthly VIX future's daily settlement by its final settlement
    date (outlook-model 4 section 2b), from Cboe's free per-contract files as held in
    ``lab.vx_settlement``. Which two are the front and second month is the feature build's
    (``outlook_features.vx_pair``: the next two monthly expiries by Cboe's calendar, so a missing
    front row never lets the second and third pass as a pair). Nothing when not fetched yet."""
    if not conn.execute("select to_regclass('lab.vx_settlement') is not null").fetchone()[0]:
        return {}
    where, args = ("where day <= %s::date", (through,)) if through else ("", ())
    by: dict[dt.date, dict[dt.date, float]] = defaultdict(dict)
    for expiry, d, settle in conn.execute(f"select expiry, day, settle from lab.vx_settlement {where}", args).fetchall():
        if expiry > d and settle is not None and settle > 0:
            by[d][expiry] = float(settle)
    return dict(by)


# ---------------------------------------------------------------------------
# The day table: what the members say about each day


@dataclass
class MemberDay:
    """One index on one day, from its members at prior-close weights."""

    coverage: float  # index weight with a pre-market trade by 09:05
    pre: float  # implied pre-market move (members without a trade count as 0%)
    pre_top10: float  # the same for the ten largest weights alone
    weight_0935: float  # index weight with a 09:35 price
    overnight: float  # prior close -> 09:35 over the members with a price (the co return)
    close: float  # rebuilt close-to-close return
    left_out: int  # member prices dropped as bad
    split_assumed: list[str] = field(default_factory=list)  # live only: prices read as a split today

    @property
    def session(self) -> float:
        """09:35 -> close (the oc return): it chains with the overnight return to the rebuilt day."""
        return (1 + self.close) / (1 + self.overnight) - 1


def member_day(lake: Lake, w: np.ndarray, t: int, premarket: dict[str, tuple[int, float | None, float | None]]) -> MemberDay:
    """The member rebuild of day ``t`` (t >= 1) from its pre-market summaries and daily bars."""
    R, C = lake.R, lake.C
    rows = np.flatnonzero(w[:, t] > 0)
    top = set(rows[np.argsort(-w[rows, t])[:10]].tolist())
    cov = pre = pre10 = w10 = m35 = w35 = close = 0.0
    out = 0
    assumed: list[str] = []
    for k in rows:
        wt = float(w[k, t])
        if k in top:
            w10 += wt
        if not (np.isfinite(R[k, t - 1]) and R[k, t - 1] > 0):
            continue
        # On split and spin-off days the prior close is put in today's units.
        f = R[k, t] / R[k, t - 1] / (C[k, t] / C[k, t - 1]) if np.isfinite(R[k, t]) else 1.0
        if not np.isfinite(f):
            continue
        base = R[k, t - 1] * (f if abs(f - 1) >= ADJUSTED_RETURN_GAP else 1.0)
        if np.isfinite(R[k, t]):
            close += wt * (R[k, t] / base - 1)
        bars, last, c35 = premarket.get(lake.symbol_on(k, t), (0, None, None))
        if not np.isfinite(R[k, t]):
            # A session still to close: no adjusted close says whether today is a split day.
            first = last if bars > 0 and last is not None else c35
            q = live_split(first / base) if first is not None else 1.0
            if not np.isfinite(q):
                # A 3:2 split or a fall of a third: not told apart before the close, so not used.
                assumed.append(f"{lake.symbol_on(k, t)} left out (x{first / base:.3f}: split or news)")
                out += 1
                continue
            if q != 1.0:
                base *= q
                assumed.append(f"{lake.symbol_on(k, t)} x{q:g}")
        if bars > 0 and last is not None:
            cov += wt
            r = last / base - 1
            if abs(r) > BAD_MOVE:
                out += 1
                continue
            pre += wt * r
            if k in top:
                pre10 += wt * r
        if c35 is not None:
            r = c35 / base - 1
            if abs(r) > BAD_MOVE:
                out += 1
                continue
            w35 += wt
            m35 += wt * r
    return MemberDay(cov, pre, pre10 / max(w10, 1e-9), w35, m35 / max(w35, 1e-9), close, out, assumed)


def breadth(lake: Lake, index: str) -> np.ndarray:
    """Share of members above their 200-day average close, per day (NaN while too few have 200 bars)."""
    C, M = lake.C, lake.member[index]
    fin = np.isfinite(C)
    cs = np.cumsum(np.nan_to_num(C), 1)
    cn = np.cumsum(fin, 1)
    n = BREADTH_BARS
    ma = np.full_like(C, np.nan)
    full = np.zeros_like(fin)
    if C.shape[1] > n:
        ma[:, n:] = (cs[:, n:] - cs[:, :-n]) / n
        full[:, n:] = (cn[:, n:] - cn[:, :-n]) == n
    ok = M & full & fin
    share = ((C > ma) & ok).sum(0) / np.maximum(ok.sum(0), 1)
    covered = ok.sum(0) / np.maximum(M.sum(0), 1)
    return np.where(covered > BREADTH_COVERAGE, share, np.nan)


# ---------------------------------------------------------------------------
# Index-level conditions and the setup library (section 6a)


def rsi(p: np.ndarray, n: int) -> np.ndarray:
    """Wilder's RSI of a close series."""
    out = np.full(len(p), np.nan)
    if len(p) <= n:
        return out
    d = np.diff(p)
    up, down = np.maximum(d, 0), np.maximum(-d, 0)
    a, b = up[:n].mean(), down[:n].mean()
    out[n] = 100 * a / (a + b) if a + b else 50.0
    for k in range(n, len(d)):
        a = (a * (n - 1) + up[k]) / n
        b = (b * (n - 1) + down[k]) / n
        out[k + 1] = 100 * a / (a + b) if a + b else 50.0
    return out


#: Bond-market closures on NYSE sessions (SIFMA), when FRED's bond series publish nothing:
#: Columbus Day and Veterans Day by rule, and fixed extra days. Known in advance, so on such a
#: day the last published observation is the one in force (owner, 2026-12-18).
BOND_HOLIDAYS_EXTRA = frozenset({dt.date(2021, 12, 31)})


def bond_holiday(day: dt.date) -> bool:
    """Columbus Day (second Monday of October), Veterans Day (November 11; a Saturday moves to
    the Friday, a Sunday to the Monday) or a listed extra day. Used only when FRED holds no
    observation for the day, so a day the bond market in fact kept open costs nothing."""
    if day in BOND_HOLIDAYS_EXTRA:
        return True
    if day.month == 10 and day.weekday() == 0 and 8 <= day.day <= 14:
        return True
    vet = dt.date(day.year, 11, 11)
    vet = vet - dt.timedelta(days=1) if vet.weekday() == 5 else vet + dt.timedelta(days=1) if vet.weekday() == 6 else vet
    return day == vet


def fred_index(keys: list[dt.date], pos: dict[dt.date, int], as_of: dt.date) -> int | None:
    """Which observation is in force at a close whose prior session is ``as_of``: the one dated
    ``as_of``; on a bond-market holiday the last one published before it (within a week);
    otherwise none (not posted yet)."""
    k = pos.get(as_of)
    if k is not None or not bond_holiday(as_of):
        return k
    j = bisect.bisect_left(keys, as_of) - 1
    return j if j >= 0 and (as_of - keys[j]).days <= 7 else None


def fred_as_of(obs: dict[dt.date, float], as_of: dt.date, sessions: int = 20) -> tuple[float, float]:
    """A daily FRED series as usable at the close of session l: the observation DATED the
    session before l (``as_of``; reading 5's d+2 relative to the session predicted) and its
    change over ``sessions`` observations. Empty when that dated observation is not held, in
    history and live alike (FRED had not posted it yet), and never an older observation instead
    (owner's review, 2026-12-18: the positional rule read l-1 in history but l-2 live, because
    live FRED had not posted l). On a bond-market holiday (``bond_holiday``) FRED publishes
    nothing, and the last published observation is the one in force."""
    keys = sorted(obs)
    k = fred_index(keys, {d: i for i, d in enumerate(keys)}, as_of)
    if k is None:
        return float("nan"), float("nan")
    level = obs[keys[k]]
    return level, (level - obs[keys[k - sessions]]) if k >= sessions else float("nan")


def credit_change(baa: dict[dt.date, float], as_of: dt.date, sessions: int = 20) -> float:
    """BAA10Y's 20-observation change as usable at a close: ``as_of`` is the session before
    that close, and the observation dated that day must be held (``fred_as_of``)."""
    return fred_as_of(baa, as_of, sessions)[1]


@dataclass
class PriorClose:
    """What is known about an index at a close, for the next session's setups."""

    day: dt.date  # the close these are as of
    r1: float
    r5: float
    rsi2: float
    vix: float
    vix_change: float
    down_days: int | None  # close-to-close down days among the last five (a flat day counts); None when not known
    credit: float
    breadth: float


def prior_close_table(
    official: dict[dt.date, float],
    vix: dict[dt.date, float],
    baa: dict[dt.date, float],
    breadth_by_day: dict[dt.date, float],
    through: dt.date | None = None,
    grid: list[dt.date] | None = None,
) -> dict[dt.date, PriorClose]:
    """Conditions as of each close, keyed by that close's day.

    Without ``grid`` the days are those holding both an official close and a VIX close (the
    live run fills its newest close first). With ``grid`` (the sessions, as the feature table
    reads them) a session missing either leaves no row for any close whose 5-day look-back or
    RSI would span it, so no condition silently covers six sessions."""
    if grid is None:
        ds = sorted(d for d in official if d in vix and (through is None or d <= through))
    else:
        ds = [d for d in grid if through is None or d <= through]
    p = np.array([official.get(d, np.nan) for d in ds], dtype=float)
    v = np.array([vix.get(d, np.nan) for d in ds], dtype=float)
    ok = np.isfinite(p) & np.isfinite(v)
    r2 = np.full(len(ds), np.nan)
    # RSI per run of consecutive sessions with both closes (the whole list without a grid).
    edges = np.flatnonzero(np.diff(np.r_[0, ok.astype(int), 0]))
    for a, b in zip(edges[::2], edges[1::2]):
        r2[a:b] = rsi(p[a:b], 2)
    out: dict[dt.date, PriorClose] = {}
    for l in range(6, len(ds)):
        if not ok[l - 5 : l + 1].all() or not np.isfinite(r2[l]):
            continue
        d = ds[l]
        out[d] = PriorClose(
            day=d,
            r1=p[l] / p[l - 1] - 1,
            r5=p[l] / p[l - 5] - 1,
            rsi2=float(r2[l]),
            vix=float(v[l]),
            vix_change=v[l] / v[l - 1] - 1,
            down_days=int(sum(p[j] <= p[j - 1] for j in range(l - 4, l + 1))),
            credit=credit_change(baa, ds[l - 1]) if baa else float("nan"),
            breadth=breadth_by_day.get(d, float("nan")),
        )
    return out


def partial_prior_close(
    official: dict[dt.date, float], vix: dict[dt.date, float], grid: list[dt.date], prior: dt.date
) -> tuple[PriorClose, list[dt.date]]:
    """The prior close when its 5-day look-back spans a session without an official or VIX
    close (owner's review of PR 727): the one-day return, the VIX and its one-day change where
    their two sessions are held, as the feature table's own and volatility columns read them;
    everything that needs the six sessions is missing. Also returns the sessions missing."""
    ds = [d for d in grid if d <= prior][-7:]
    missing = [d for d in ds if d not in official or d not in vix]
    before = ds[-2] if len(ds) >= 2 else None
    nan = float("nan")

    def ratio(series: dict[dt.date, float]) -> float:
        if before is None or prior not in series or before not in series:
            return nan
        return series[prior] / series[before] - 1

    return (
        PriorClose(day=prior, r1=ratio(official), r5=nan, rsi2=nan, vix=vix.get(prior, nan), vix_change=ratio(vix),
                   down_days=None, credit=nan, breadth=nan),
        missing,
    )


def _dip(c: PriorClose, down: int, r5: float, vix: tuple[float, float], calm: bool, credit: float, breadth_min: float | None) -> bool:
    return bool(
        c.down_days >= down
        and c.r5 <= r5
        and vix[0] <= c.vix <= vix[1]
        and (not calm or c.vix_change <= 0.20)
        and c.credit <= credit
        and (breadth_min is None or c.breadth >= breadth_min)
    )


def evening_setups(c: PriorClose, event_day: bool, with_breadth: bool = True) -> dict[str, bool]:
    """The setups on prior-close conditions only: what the close snapshot can know."""
    b = (lambda x: x) if with_breadth else (lambda x: None)
    return {
        "washout": bool(c.r5 <= -0.03 and c.rsi2 <= 10 and c.vix >= 20),
        "capitulation": bool(c.r1 <= -0.015 and c.vix_change >= 0.10),
        "overbought": bool(c.r5 >= 0.03 and c.rsi2 >= 95),
        "event_vix20": bool(event_day and c.vix >= 20),
        "dip_loose": _dip(c, 3, -0.01, (13, 32), False, 0.20, b(0.35)),
        "dip_middle": _dip(c, 3, -0.015, (15, 30), True, 0.15, b(0.40)),
        "dip_strict": _dip(c, 4, -0.02, (15, 30), True, 0.15, b(0.50)),
    }


def preopen_setups(c: PriorClose, event_day: bool, pre: float, pre_top10: float, coverage: float) -> dict[str, bool]:
    """The setups as the pre-open snapshot sees them: prior close plus the implied pre-market move."""
    e = evening_setups(c, event_day)
    return {
        "washout_bounce": bool(e["washout"] and pre >= 0.003),
        "capitulation_follow": bool(e["capitulation"] and pre >= 0.003 and coverage >= 0.6),
        "premarket_up": bool(pre >= 0.008 and pre_top10 > 0),
        "premarket_down": bool(pre <= -0.008 and pre_top10 < 0),
        "overbought_exhaustion": bool(e["overbought"] and pre <= 0),
        "event_vix20": e["event_vix20"],
        "dip_loose": e["dip_loose"],
        "dip_middle": e["dip_middle"],
        "dip_strict": e["dip_strict"],
    }


SETUP_NAMES = {
    "washout": "Washout",
    "capitulation": "Capitulation",
    "overbought": "Overbought",
    "event_vix20": "Event day, VIX 20+",
    "dip_loose": "Healthy-market dip, Loose",
    "dip_middle": "Healthy-market dip, Middle",
    "dip_strict": "Healthy-market dip, Strict",
    "washout_bounce": "Washout bounce",
    "capitulation_follow": "Capitulation follow-through",
    "premarket_up": "Strong pre-market, up",
    "premarket_down": "Strong pre-market, down",
    "overbought_exhaustion": "Overbought exhaustion",
}


def wilson(k: int, n: int, z: float = 1.645) -> tuple[float, float]:
    """Wilson 90% interval of k in n, in percent."""
    if not n:
        return (float("nan"), float("nan"))
    p = k / n
    c = (p + z * z / 2 / n) / (1 + z * z / n)
    h = z * math.sqrt(p * (1 - p) / n + z * z / 4 / n / n) / (1 + z * z / n)
    return 100 * (c - h), 100 * (c + h)


# ---------------------------------------------------------------------------
# One row per index and day


@dataclass
class OutlookDay:
    index: str
    day: dt.date
    prior: PriorClose  # conditions at the close before
    members: MemberDay
    official: float  # official close-to-close return (the cc label)
    event_day: bool

    @property
    def labelled(self) -> bool:
        """Enough weight had a 09:35 price for the co and oc labels."""
        return self.members.weight_0935 >= LABEL_WEIGHT


def outlook_days(
    lake: Lake,
    index: str,
    official: dict[dt.date, float],
    vix: dict[dt.date, float],
    baa: dict[dt.date, float],
    premarket: dict[dt.date, dict[str, tuple[int, float | None, float | None]]],
    event_days: set[dt.date],
    w: np.ndarray | None = None,
    grid: list[dt.date] | None = None,
) -> list[OutlookDay]:
    """Every day with official closes, a prior-close row and pre-market summaries. ``grid``
    (the sessions) makes the prior-close rows gap-aware, as the feature table reads them."""
    w = weights(lake, index) if w is None else w
    dates = lake.dates
    br = dict(zip(dates, breadth(lake, index).tolist()))
    prior = prior_close_table(official, vix, baa, br, grid=grid)
    # The close before each day: the previous session on the grid (a day after a gap has none).
    closes = sorted(prior) if grid is None else list(grid)
    before = {b: a for a, b in zip(closes[:-1], closes[1:])}
    out: list[OutlookDay] = []
    for t, d in enumerate(dates):
        if t < 1 or d not in premarket or d not in before or before[d] not in prior or d not in official:
            continue
        l = before[d]
        out.append(OutlookDay(index, d, prior[l], member_day(lake, w, t, premarket[d]), official[d] / official[l] - 1, d in event_days))
    return out


# ---------------------------------------------------------------------------
# Stages


def rebuild_check(lake: Lake, official: dict[str, dict[dt.date, float]]) -> dict[str, Any]:
    """The rebuilt close-to-close return against the official one, by year (reading 2)."""
    dates = lake.dates
    P = member_returns(lake.C, lake.R)
    year = np.array([d.year for d in dates])
    out: dict[str, Any] = {}
    for index in INDEXES:
        w = weights(lake, index)
        x = (w * P).sum(0)
        px = official[OFFICIAL[index]]
        r = np.array([np.nan] + [px[b] / px[a] - 1 if a in px and b in px else np.nan for a, b in zip(dates[:-1], dates[1:])])
        years = []
        # The share count behind day t's weight is the one in force on t-1.
        lagged = np.zeros_like(lake.SRC)
        lagged[:, 1:] = lake.SRC[:, :-1]
        for y in sorted(set(year.tolist())):
            k = np.isfinite(r) & (year == y) & (np.arange(len(dates)) > 0) & (w.sum(0) > 0)
            if k.sum() < 20:
                continue
            a, b = x[k], r[k]
            agree = (a > 0) == (b > 0)
            years.append(
                {
                    "year": int(y),
                    "weight_by_source": {
                        name: round(100 * float((w[:, k] * (lagged[:, k] == code)).sum(0).mean()), 2)
                        for name, code in SOURCE_NAMES
                        if code not in (SRC_FILED, SRC_NONE)
                    },
                    "days": int(k.sum()),
                    "correlation": round(float(np.corrcoef(a, b)[0, 1]), 4),
                    "agreement": round(100 * float(agree.mean()), 1),
                    "disagree": int((~agree).sum()),
                    "mean_miss_bp": round(1e4 * float(np.abs(a - b).mean()), 1),
                    "largest_miss_bp": round(1e4 * float(np.abs(a - b).max()), 0),
                    "passes": bool(np.corrcoef(a, b)[0, 1] >= 0.995 and agree.mean() >= 0.97),
                }
            )
        last = w[:, -1]
        out[index] = {
            "years": years,
            "weight_by_source_last_day": {name: round(100 * float(last[lagged[:, -1] == code].sum()), 2) for name, code in SOURCE_NAMES},
            "members_last_day": int((last > 0).sum()),
            "unweighted_members_last_day": sorted(
                lake.symbol[k] for k in np.flatnonzero(lake.member[index][:, -1] & ~(last > 0))
            ),
        }
    out["rejected_counts"] = len(lake.rejected)
    return out


def setup_table(days: list[OutlookDay], first_year: int = 2016, last_year: int = 2024) -> dict[str, Any]:
    """The setup report's tables for one index: each setup's days and up rates by outcome."""
    rows = [d for d in days if first_year <= d.day.year <= last_year]

    def rate(sel: list[OutlookDay], value: Callable[[OutlookDay], float]) -> dict[str, Any]:
        v = np.array([value(d) for d in sel])
        if not len(v):
            return {"days": 0}
        lo, hi = wilson(int((v > 0).sum()), len(v))
        return {"days": len(v), "up": round(100 * float((v > 0).mean()), 1), "low": round(lo, 1), "high": round(hi, 1), "mean_bp": round(1e4 * float(v.mean()), 1)}

    outcomes: dict[str, Callable[[OutlookDay], float]] = {
        "close_to_close": lambda d: d.official,
        "overnight": lambda d: d.members.overnight,
        "session": lambda d: d.members.session,
    }
    labelled = [d for d in rows if d.labelled]
    out: dict[str, Any] = {
        "days": len(rows),
        "labelled_days": len(labelled),
        "left_out": [str(d.day) for d in rows if not d.labelled],
        "ordinary": {"close_to_close": rate(rows, outcomes["close_to_close"]), **{k: rate(labelled, f) for k, f in outcomes.items() if k != "close_to_close"}},
        "preopen": {},
        "evening": {},
    }
    fired_pre = [preopen_setups(d.prior, d.event_day, d.members.pre, d.members.pre_top10, d.members.coverage) for d in rows]
    for key in fired_pre[0] if fired_pre else ():
        sel = [d for d, f in zip(rows, fired_pre) if f[key]]
        out["preopen"][key] = {"close_to_close": rate(sel, outcomes["close_to_close"]), "session": rate([d for d in sel if d.labelled], outcomes["session"])}
    fired_eve = [evening_setups(d.prior, d.event_day) for d in labelled]
    for key in fired_eve[0] if fired_eve else ():
        sel = [d for d, f in zip(labelled, fired_eve) if f[key]]
        out["evening"][key] = {k: rate(sel, f) for k, f in outcomes.items()}
    return out


def load_event_days(path: Path | None) -> set[dt.date]:
    """FOMC, CPI and NFP days, from the file the companion writes out of the repo's table."""
    if not path or not path.exists():
        return set()
    return {dt.date.fromisoformat(d) for d in json.loads(path.read_text())}


def outlook_dir(home: Path) -> Path:
    return home / "lab" / "ml" / "outlook"


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook")
    p.add_argument("stage", choices=("check", "setups"))
    p.add_argument("--home", required=True)
    p.add_argument("--through", help="Use data up to this day only (default: everything stored)")
    p.add_argument("--events", help="JSON list of FOMC/CPI/NFP days")
    a = p.parse_args(argv)
    import psycopg  # noqa: PLC0415

    home = Path(a.home)
    out_dir = outlook_dir(home)
    out_dir.mkdir(parents=True, exist_ok=True)
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        lake = load_lake(conn, a.through)
        series = load_series(conn, ("spx", "ndx", "vix", "baa10y"))
        if a.stage == "check":
            result = rebuild_check(lake, series)
            (out_dir / "check.json").write_text(json.dumps(result, indent=1))
            for index in INDEXES:
                print(f"\n{index.upper()}: year  days  correlation  up/down agreement  mean miss  largest  passes  weight on weighted / stale / estimate / backfilled counts")
                for y in result[index]["years"]:
                    by = y["weight_by_source"]
                    print(
                        f"  {y['year']}  {y['days']:4d}  {y['correlation']:.4f}  {y['agreement']:5.1f}% ({y['disagree']})"
                        f"  {y['mean_miss_bp']:5.1f} bp  {y['largest_miss_bp']:4.0f} bp  {'yes' if y['passes'] else 'NO '}"
                        f"  {by['weighted']:5.2f}% / {by['stale']:5.2f}% / {by['estimate']:5.2f}% / {by['backfilled']:5.2f}%"
                    )
                print(f"  weight by share-count source on the last day: {result[index]['weight_by_source_last_day']}")
                if result[index]["unweighted_members_last_day"]:
                    print(f"  members without a weight on the last day: {', '.join(result[index]['unweighted_members_last_day'])}")
            print(f"\nRejected share counts: {result['rejected_counts']}")
            return 0
        premarket = load_premarket(conn, a.through)
        events = load_event_days(Path(a.events) if a.events else None)
        result = {}
        for index in INDEXES:
            days = outlook_days(lake, index, series[OFFICIAL[index]], series["vix"], series["baa10y"], premarket, events)
            result[index] = setup_table(days)
            t = result[index]
            print(f"\n{index.upper()}: {t['days']} days 2016-2024, {t['labelled_days']} with a 09:35 level (left out: {', '.join(t['left_out']) or 'none'})")
            print(f"  ordinary: {t['ordinary']}")
            for view in ("preopen", "evening"):
                for key, row in t[view].items():
                    print(f"  {view:8s} {SETUP_NAMES[key]:32s} " + "  ".join(f"{k} {v.get('days', 0)}d {v.get('up', '-')}%" for k, v in row.items()))
        (out_dir / "setups.json").write_text(json.dumps(result, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
