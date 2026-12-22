"""Frozen definitions of the volume-profile levels study (spec v1 + amendments = v1.1).

Every band, window and reading lives here and nowhere else. `definitions_hash()`
is the sha256 of the canonical JSON of DEFINITIONS; amendment B4 commits it
with a timestamp before the first test reads any outcome. A change to any value
is a new version and a new trial (B3).

Spec v1: https://drive.google.com/file/d/1ev4qECmM1cwd-RVf9QY-Umtb_mtOo2Vm/view
Amendments (v1.1): https://drive.google.com/file/d/1Ut0uGlPl-XRbYw_EfRq0ibuJoThpw63J/view
Second amendments (v1.2): https://drive.google.com/file/d/1epZSzG-pEhg_KzUBnNpY3sAwfMy031Kp/view
(F bands, G mirror placebos off real levels, H economic interval, I verification, J code freeze)
"""

from __future__ import annotations

import hashlib
import json

VERSION = "vp-levels 1.2"

#: The first test reads these years only (B2). Nothing on or after SEALED_FROM is read.
FIRST_TEST_FROM = "2016-01-04"
FIRST_TEST_TO = "2019-12-31"
SEALED_FROM = "2020-01-01"

#: Level types (§3), in report order.
LEVEL_TYPES = ("vah", "val", "poc", "vwap", "prior_high", "prior_low", "prior_close", "pm_high", "pm_low")
BEHAVIOURS = ("rejection", "acceptance")
HORIZONS = (30, 60)
PLACEBO_KINDS = ("mirror", "random")

DEFINITIONS: dict = {
    "version": VERSION,
    "sample": {"first_test": [FIRST_TEST_FROM, FIRST_TEST_TO], "sealed_from": SEALED_FROM},
    "session": {"pre_from_minute": 240, "open_minute": 570},
    "profile": {
        # §3, readings D: bin width = 0.05% of the profiled session's close, grid anchored at 0;
        # each bar's volume spread in equal shares over the bins its high to low spans.
        "bin_fraction": 0.0005,
        "value_area_share": 0.70,
        # POC ties: bin nearer the profiled session's close, then the lower bin.
        # Value area: add the single larger neighbouring bin; a tie goes to the side nearer the close.
        "prominence_distance_fraction": 0.0025,  # of the profiled session's close; empty if no bin that far
        "vah_val": "outer edges of the value area's top and bottom bins",
        "poc_price": "centre of the POC bin",
    },
    "unit": {
        # §4: u = sample standard deviation (ddof 1) of 5-minute regular-session returns over the
        # prior 20 sessions; 5-minute bars from 1-minute closes on the 09:30 grid, a missing bucket
        # carries the last close, buckets after the session's last bar are left out; the first return of a session runs from the first bar's open
        # (the open gap is left out). A band in dollars = multiple x u x prior close.
        "sessions": 20,
        "min_sessions": 15,
        "bucket_minutes": 5,
        "buckets": "09:30 grid from the first to the last bucket with a bar; a gap carries the last close",
    },
    "events": {
        # §5
        "opening_range_minutes": [570, 585],  # 09:30 to 09:45
        "window_minutes": [585, 690],  # approaches from the 09:45 bar to before 11:30
        "eligible_outside_or": 0.5,
        "vwap_eligible_distance": 2.0,
        "approach_from": 2.0,  # judged on a 1-minute close at or after 09:45
        "approach_band": 0.25,  # the bar's range touches level +/- 0.25u
        "classify_minutes": 15,  # bars starting before approach minute + 15, approach bar included
        "rejection_back": 1.0,
        "beyond": 0.25,
        "acceptance_closes": 5,  # consecutive closes beyond
        "first_to_complete_classifies": True,
        "price_at_0945": "close of the last bar before 09:45",
        "vwap": "running, through the current bar, bar vw x volume (typical price if vw missing)",
        "open_category": "09:30 open against the prior VAH and VAL",
    },
    "outcome": {
        # §6: entry = open of the first bar after the classifying bar; exit at h minutes =
        # close of the last bar starting before entry minute + h; in units of u.
        "horizons": list(HORIZONS),
        "cost_bps_per_side": 5.0,  # C2, the app's costs (L2)
        "cost_bps_per_side_reported": 2.0,
    },
    "placebo": {
        # §7 with D1, F, G: fixed levels: mirror = 2 x price at 09:45 - level; random = uniform in
        # the prior session's range, 10 draws then skipped and counted. VWAP: mirror = VWAP +
        # constant putting it at the mirrored distance at 09:45; random = VWAP + constant uniform in
        # +/- the prior range, at least 2.0u from the 09:45 price. Every placebo (mirror and random)
        # at least 0.5u from every real level at 09:45 (VWAP at 09:44), else skipped and counted.
        "min_distance_from_real": 0.5,
        "vwap_random_min_distance_from_0945": 2.0,
        "random_draws": 10,
        "seed": "sha256 of 'symbol|day|type|kind|seed' (first 8 bytes)",
    },
    "test": {
        # C1-C5
        "statistic": "mean signed outcome in u at real levels minus mean at pooled placebos (mirror and random)",
        "economic": "mean net outcome at real levels (fraction, 5 bps a side) above zero and the lower end of its date-clustered 95% interval above zero",
        "interval_z": 1.959963984540054,
        "se": "clustered by date",
        "bh_q": 0.05,
        "tests": 36,
        "pass_years_first_test": [3, 4],
        "pass_years_confirmation": [4, 5],
        "control": "levels from a different randomly drawn session of the same name, scaled by the prior closes",
    },
    "guards": {
        "other_company_open_tolerance": 0.30,  # 09:30 open vs the day's own raw open (as the pre-market store)
        "adjustment_change": 0.02,  # split or special dividend between prior and current session: skipped
    },
}


def canonical(obj: object) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()


def definitions_hash() -> str:
    return hashlib.sha256(canonical(DEFINITIONS)).hexdigest()


def assert_unsealed(day: str) -> None:
    """Stage 0 and the first test never read a day on or after SEALED_FROM."""
    if day >= SEALED_FROM:
        raise PermissionError(f"{day} is sealed for this study (reads only days before {SEALED_FROM})")
