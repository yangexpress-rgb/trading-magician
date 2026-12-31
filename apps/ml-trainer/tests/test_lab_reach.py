"""Size and reach for search runs (N984): the smallest effect a run could have confirmed."""

import numpy as np

from lab.engine import MIN_DSR, deflated_sharpe, hac_t, smallest_confirmable


def _shifted(series: np.ndarray, mean: float) -> np.ndarray:
    return series - series.mean() + mean


def test_a_series_at_the_smallest_mean_sits_on_the_bar() -> None:
    rng = np.random.default_rng(3)
    s = rng.normal(0.0002, 0.01, 1500)
    for trials, bar in ((500.0, 0.5), (5.0, 4.0)):
        sm = smallest_confirmable(s, trials, 0.002, 4, bar)
        assert sm is not None
        at = _shifted(s, sm["mean"])
        # Shifted to the smallest mean it clears both bars, just; a little less and it does not.
        dsr, t = deflated_sharpe(at, trials, 0.002, 4), hac_t(at, 4)
        assert (abs(dsr - MIN_DSR) < 1e-3 and t >= bar - 1e-6) or (abs(t - bar) < 1e-6 and dsr >= MIN_DSR - 1e-3)
        below = _shifted(s, sm["mean"] * 0.98)
        assert deflated_sharpe(below, trials, 0.002, 4) < MIN_DSR or hac_t(below, 4) < bar
        assert abs(sm["t"] - hac_t(at, 4)) < 1e-6


def test_more_tries_need_a_larger_effect() -> None:
    rng = np.random.default_rng(4)
    s = rng.normal(0.0, 0.01, 1000)
    few = smallest_confirmable(s, 10.0, 0.002, 4, 0.0)
    many = smallest_confirmable(s, 10_000.0, 0.002, 4, 0.0)
    assert few is not None and many is not None
    assert many["mean"] > few["mean"] > 0


def test_nothing_to_read_on_a_flat_series() -> None:
    assert smallest_confirmable(np.zeros(100), 10.0, 0.002, 4, 2.0) is None
    assert smallest_confirmable(np.ones(2), 10.0, 0.002, 4, 2.0) is None
