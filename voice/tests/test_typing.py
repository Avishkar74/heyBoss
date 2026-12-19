"""Negative tests: typing and lone knocks must not wake the assistant.

All audio here is SYNTHETIC, generated from fixed seeds while the test runs: a room
noise floor of 0.0002 rms plus decaying noise bursts. None of it is a recording of a
keyboard, a clap or a room.
"""

import pathlib
import sys
import unittest

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from voice import frames, trigger  # noqa: E402
from voice.tools import make_clap_fixtures as fixtures  # noqa: E402

RATE = frames.SAMPLE_RATE
AMBIENT_RMS = 0.0002
PROBE_THRESHOLD = 0.004  # passed as abs_min; k * ambient is far below it
SEED = 20261219
TYPING_START = 2.005  # just after the calibration seconds
CLICKS = 40


def add_click(samples, rng, at, level):
    """A 5 ms sharp transient, ringing out over 20-40 ms; loudest 20 ms frame rms `level`."""
    decay = rng.uniform(0.020, 0.040)
    size = int(decay * RATE)
    seconds = np.arange(size) / RATE
    burst = rng.choice((-1.0, 1.0), size) * rng.uniform(0.5, 1.0, size)
    # The 5 ms strike (1.5 ms time constant) over a tail 26 dB down that dies by `decay`.
    burst *= np.where(seconds < 0.005, np.exp(-seconds / 0.0015), 0.0) + 0.05 * np.exp(
        -seconds / (decay / 5))
    start = int(round(at * RATE))
    first = start // frames.FRAME_SAMPLES * frames.FRAME_SAMPLES
    placed = np.zeros(3 * frames.FRAME_SAMPLES + size)
    placed[start - first:start - first + size] = burst
    loudest = max(np.sqrt(np.mean(placed[i:i + frames.FRAME_SAMPLES] ** 2))
                  for i in range(0, size + frames.FRAME_SAMPLES, frames.FRAME_SAMPLES))
    samples[start:start + size] += burst * (level / loudest)


def scene(times, seconds, level, seed=SEED):
    """Frames of room noise with one click at each time."""
    rng = np.random.default_rng(seed)
    samples = fixtures.noise(rng, seconds, AMBIENT_RMS)
    for at in times:
        add_click(samples, rng, at, level)
    samples = samples.astype(np.float32)
    return [samples[i:i + frames.FRAME_SAMPLES]
            for i in range(0, samples.size - frames.FRAME_SAMPLES + 1, frames.FRAME_SAMPLES)]


def typing_times(seed=SEED):
    """40 key times: gaps of 80-350 ms, with six 500 ms pauses."""
    rng = np.random.default_rng(seed)
    gaps = rng.uniform(0.080, 0.350, CLICKS - 1)
    gaps[rng.choice(CLICKS - 1, 6, replace=False)] = 0.500
    return TYPING_START + np.concatenate(([0.0], np.cumsum(gaps)))


def window_pairs(onsets):
    """How many pairs of onsets are spaced like the two claps of a double clap."""
    return sum(trigger.MIN_GAP_SECONDS - 1e-9 <= later - earlier <= trigger.MAX_GAP_SECONDS + 1e-9
               for i, earlier in enumerate(onsets) for later in onsets[i + 1:])


def onsets_seen(source, **options):
    """The transients the detector itself accepts, before any pairing."""
    detector = trigger.ClapTrigger(source, **options)
    threshold = detector.calibration()["threshold"]
    return [start for start, sharp, *_ in detector._transients(threshold)
            if start is not None and sharp]


class TypingTest(unittest.TestCase):
    def test_typing_does_not_fire(self):
        times = typing_times()
        self.assertEqual(len(times), CLICKS)
        self.assertLess(times[-1], TYPING_START + 12.0)
        for level in (0.005, 0.015):
            source = scene(times, TYPING_START + 14.0, level)
            for label, options in (("current", {}), ("probe", {"abs_min": PROBE_THRESHOLD})):
                with self.subTest(level=level, threshold=label):
                    onsets = onsets_seen(source, **options)
                    events = list(trigger.ClapTrigger(source, **options))
                    print(f"\ntyping level={level} threshold={label}: onsets={len(onsets)} "
                          f"window_pairs={window_pairs(onsets)} triggers={len(events)}")
                    self.assertEqual(events, [])
                    if label == "probe":  # not passing because the clicks are unheard
                        self.assertGreaterEqual(len(onsets), CLICKS // 2)
                        self.assertGreater(window_pairs(onsets), 0)

    def test_typing_does_not_fire_with_other_seeds(self):
        for seed in range(50):
            for level in (0.005, 0.015):
                with self.subTest(seed=seed, level=level):
                    source = scene(typing_times(seed), TYPING_START + 14.0, level, seed)
                    self.assertEqual(list(trigger.ClapTrigger(source, abs_min=PROBE_THRESHOLD)), [])

    def test_one_transient_does_not_fire(self):
        for name, level in (("clap", 0.1), ("loud knock", 0.3)):
            for label, options in (("current", {}), ("probe", {"abs_min": PROBE_THRESHOLD})):
                with self.subTest(name=name, threshold=label):
                    source = scene((TYPING_START,), TYPING_START + 2.0, level)
                    self.assertEqual(len(onsets_seen(source, **options)), 1)
                    self.assertEqual(list(trigger.ClapTrigger(source, **options)), [])

    def test_quiet_double_tap_fires_at_the_probe_threshold(self):
        for gap in (0.16, 0.30, 0.68):
            with self.subTest(gap=gap):
                source = scene((TYPING_START, TYPING_START + gap), 4.5, 0.015)
                events = list(trigger.ClapTrigger(source, abs_min=PROBE_THRESHOLD))
                self.assertEqual(len(events), 1)


class IsolationTest(unittest.TestCase):
    """A pair inside a longer run of transients is typing, not a double tap."""

    def count(self, *offsets, seconds=6.0):
        source = scene([TYPING_START + offset for offset in offsets], TYPING_START + seconds, 0.015)
        return len(list(trigger.ClapTrigger(source, abs_min=PROBE_THRESHOLD)))

    def test_run_length(self):
        self.assertEqual(self.count(0.0, 0.3), 1)
        self.assertEqual(self.count(0.0, 0.3, 0.6), 1)
        self.assertEqual(self.count(0.0, 0.3, 0.6, 0.9), 0)

    def test_transients_before_or_after_the_pair_block_it(self):
        self.assertEqual(self.count(0.0, 0.1, 0.2, 0.5), 0)  # before: 100 ms keys, then a gap
        self.assertEqual(self.count(0.0, 0.3, 0.9, 1.5), 0)  # after: more within the quiet period

    def test_a_dull_transient_still_breaks_the_isolation(self):
        times = (TYPING_START, TYPING_START + 0.3, TYPING_START + 0.6)
        source = scene(times, 6.0, 0.015)
        tap = scene((TYPING_START + 0.9,), 6.0, 0.015)
        index = int((TYPING_START + 0.9) / 0.02)
        flat = np.full(frames.FRAME_SAMPLES, 0.01, dtype=np.float32)
        flat[::2] *= -1  # crest 1: loud and short, but no clap
        self.assertEqual(len(list(trigger.ClapTrigger(source, abs_min=PROBE_THRESHOLD))), 1)
        for name, fourth in (("sharp", tap[index]), ("dull", flat)):
            with self.subTest(fourth=name):
                longer = source[:index] + [fourth] + source[index + 1:]
                self.assertEqual(
                    list(trigger.ClapTrigger(longer, abs_min=PROBE_THRESHOLD)), [])

    def test_a_quiet_period_separates_the_pair(self):
        # Far enough apart to also clear the 1.5 s refractory period.
        self.assertEqual(self.count(0.0, 0.3, 2.0, 2.3), 2)

    def test_a_pair_at_the_end_of_the_stream_still_fires(self):
        self.assertEqual(self.count(0.0, 0.3, seconds=0.5), 1)


if __name__ == "__main__":
    unittest.main()
