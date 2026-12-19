"""python -m voice.live_test --diagnose with synthetic audio; no sound hardware."""

import contextlib
import io
import json
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from voice import live_test, main, trigger  # noqa: E402
from voice.frames import FRAME_SAMPLES, MicUnavailable  # noqa: E402

CALIBRATION_FRAMES = 100  # 2 s of 20 ms frames


def synthetic_frame(amplitude):
    """Synthetic: a square wave, so RMS and peak both equal the amplitude."""
    frame = np.full(FRAME_SAMPLES, amplitude, dtype=np.float32)
    frame[1::2] *= -1
    return frame


def synthetic_audio(noise, bursts=(), count=300):
    """Synthetic: quiet-room frames, then `count` frames with {index: amplitude} bursts."""
    bursts = dict(bursts)
    room = [synthetic_frame(noise) for _ in range(CALIBRATION_FRAMES)]
    return room + [synthetic_frame(bursts.get(index, noise)) for index in range(count)]


class DiagnoseTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = pathlib.Path(directory.name) / "diagnostic.json"

    def run_diagnose(self, frames):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = live_test.diagnose(frames, "synthetic mic", path=self.path)
        self.assertEqual(code, 0)
        return out.getvalue().splitlines(), json.loads(self.path.read_text(encoding="utf-8"))

    def test_silence_is_no_signal(self):
        lines, result = self.run_diagnose(synthetic_audio(0.0))
        self.assertEqual(result["verdict"], "NO SIGNAL")
        self.assertEqual((result["max_rms"], result["max_peak"], result["crossings"]), (0, 0, 0))
        self.assertIn("input level", lines[-1])

    def test_quiet_burst_is_below_threshold_with_the_ratio(self):
        lines, result = self.run_diagnose(synthetic_audio(0.001, {53: 0.01}))
        self.assertEqual(result["verdict"], "BELOW THRESHOLD")
        self.assertIn("max_rms/threshold = 0.50", lines[-1])
        # The burst falls between two printed lines and still shows in one of them.
        self.assertEqual(max(sample["level"] for sample in result["samples"]), 0.01)

    def test_loud_double_burst_is_above_threshold_with_two_crossings(self):
        lines, result = self.run_diagnose(synthetic_audio(0.001, {50: 0.5, 70: 0.5, 71: 0.3}))
        self.assertEqual(result["verdict"], "ABOVE THRESHOLD")
        self.assertEqual(result["crossings"], 2)
        self.assertIn("2 separate crossings, longest 0.04 s", lines[-1])

    def test_nothing_above_the_room_is_inconclusive(self):
        lines, result = self.run_diagnose(synthetic_audio(0.006))
        self.assertEqual(result["verdict"], "INCONCLUSIVE")
        self.assertIn("nothing louder than 3 x ambient", lines[-1])

    def test_json_keys_line_format_and_thirty_second_limit(self):
        lines, result = self.run_diagnose(synthetic_audio(0.001, count=2000))
        self.assertEqual(set(result), {"utc", "input", "ambient", "threshold", "max_rms",
                                       "max_peak", "crossings", "verdict", "samples"})
        self.assertEqual(len(result["samples"]), 150)
        self.assertEqual(set(result["samples"][0]), {"t", "level", "peak"})
        self.assertEqual(result["samples"][-1]["t"], 30.0)
        self.assertEqual(len(lines), 151)
        self.assertEqual(
            lines[0],
            "t=0.2s level=0.0010 peak=0.0010 ambient=0.001000 threshold=0.0200 crest=1.0 "
            "over=no max_rms=0.0010 max_peak=0.0010")

    def test_ambient_and_threshold_are_the_triggers_own(self):
        frames = synthetic_audio(0.005, {3: 0.4})
        expected = trigger.ClapTrigger(frames).calibration()
        lines, result = self.run_diagnose(frames)
        self.assertEqual((result["ambient"], result["threshold"]),
                         (expected["ambient"], expected["threshold"]))
        self.assertIn(f"ambient={expected['ambient']:.6f} "
                      f"threshold={expected['threshold']:.4f} ", lines[0])


class TransientRunTest(unittest.TestCase):
    """Synthetic bursts; with 0.001 room noise the probe level is 0.02."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = pathlib.Path(directory.name) / "diagnostic.json"

    def run_runs(self, frames):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = live_test.diagnose(frames, "synthetic mic", path=self.path, transients=True)
        self.assertEqual(code, 0)
        return out.getvalue().splitlines(), json.loads(self.path.read_text(encoding="utf-8"))

    def test_two_bursts_point_three_seconds_apart_are_two_runs(self):
        lines, result = self.run_runs(synthetic_audio(0.001, {50: 0.5, 66: 0.4}))
        self.assertEqual([run["gap_s"] for run in result["probe_runs"]], [None, 0.3])
        self.assertEqual(len(result["threshold_runs"]), 2)
        self.assertIn("run 2  start=1.32s end=1.34s dur=0.02s peak_rms=0.4000 peak=0.4000 "
                      "gap=0.30s", lines)
        self.assertIn("runs: threshold=2 probe=2 probe_gaps=0.30s", lines)
        self.assertIn("merged_candidate=no", lines)

    def test_bursts_inside_the_release_window_are_one_short_run(self):
        lines, result = self.run_runs(synthetic_audio(0.001, {50: 0.5, 56: 0.4}))
        self.assertEqual([run["duration_s"] for run in result["probe_runs"]], [0.14])
        self.assertIn("merged_candidate=no", lines)

    def test_release_boundary(self):
        release = live_test.RELEASE_FRAMES
        self.assertEqual(release, round(trigger.DECAY_SECONDS / 0.02))
        for quiet, expected in ((release - 1, 1), (release, 2)):
            _lines, result = self.run_runs(
                synthetic_audio(0.001, {50: 0.5, 51 + quiet: 0.5}))
            self.assertEqual(len(result["probe_runs"]), expected, quiet)

    def test_one_burst_is_one_run_without_a_gap(self):
        lines, result = self.run_runs(synthetic_audio(0.001, {50: 0.5}))
        self.assertEqual(result["probe_runs"], [{
            "index": 1, "start_s": 1.0, "end_s": 1.02, "duration_s": 0.02,
            "peak_rms": 0.5, "peak_sample": 0.5, "gap_s": None}])
        self.assertIn("runs: threshold=1 probe=1 probe_gaps=none", lines)

    def test_silence_has_no_runs(self):
        lines, result = self.run_runs(synthetic_audio(0.0))
        self.assertEqual((result["probe_runs"], result["threshold_runs"]), ([], []))
        self.assertIn("runs: threshold=0 probe=0 probe_gaps=none", lines)
        self.assertFalse(any(line.startswith("run ") for line in lines))

    def test_long_block_is_a_merged_candidate(self):
        lines, _result = self.run_runs(
            synthetic_audio(0.001, {index: 0.5 for index in range(50, 75)}))
        self.assertIn("merged_candidate=yes run=1 dur=0.50s", lines)
        self.assertNotIn("merged_candidate=no", lines)

    def test_probe_is_twenty_times_ambient_and_sees_below_the_threshold(self):
        frames = synthetic_audio(0.0002, {50: 0.01})
        ambient = trigger.ClapTrigger(frames).calibration()["ambient"]
        lines, result = self.run_runs(frames)
        self.assertEqual(result["probe"], 20.0 * ambient)
        self.assertEqual((len(result["probe_runs"]), len(result["threshold_runs"])), (1, 0))
        self.assertIn(f"probe={20.0 * ambient:.4f}", lines[0])

    def test_json_keys_cap_and_verdict_order(self):
        bursts = {index: 0.5 for index in range(0, 1500, 10)}
        lines, result = self.run_runs(synthetic_audio(0.001, bursts, count=1500))
        self.assertEqual(set(result), {
            "utc", "input", "ambient", "threshold", "max_rms", "max_peak", "crossings",
            "verdict", "samples", "probe", "release_frames", "probe_runs", "threshold_runs"})
        self.assertEqual((len(result["probe_runs"]), len(result["threshold_runs"])), (100, 100))
        self.assertEqual(sum(line.startswith("run ") for line in lines), 150)
        verdicts = [i for i, line in enumerate(lines) if line.startswith("VERDICT: ")]
        first_run = next(i for i, line in enumerate(lines) if line.startswith("run "))
        self.assertEqual((len(verdicts), verdicts[1]), (2, len(lines) - 1))
        self.assertLess(verdicts[0], first_run)


class DiagnoseFlagTest(unittest.TestCase):
    def run_main(self, opener):
        out, err = io.StringIO(), io.StringIO()
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(live_test, "open_mic", opener), \
                mock.patch.object(live_test, "Playback") as playback, \
                mock.patch.object(live_test, "make_tts") as tts, \
                mock.patch.object(live_test.diagnose, "__defaults__",
                                  (pathlib.Path(directory) / "diagnostic.json", 30.0)), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = live_test.main(["--diagnose"])
        playback.assert_not_called()
        tts.assert_not_called()
        return code, out.getvalue().splitlines(), err.getvalue()

    def test_uses_the_triggers_microphone_and_makes_no_sound(self):
        source = main.FrameSource(synthetic_audio(0.001))
        code, lines, _err = self.run_main(lambda: ("synthetic mic", source))
        self.assertEqual(code, 0)
        self.assertEqual(lines[0], "EXPERIMENTAL: the clap trigger is parked and off by default")
        self.assertTrue(lines[1].startswith("DIAGNOSE: clap twice"))
        self.assertEqual(lines[2], "Stay quiet for 2 seconds")
        self.assertTrue(lines[-1].startswith("VERDICT: "))

    def test_the_flag_reports_the_transient_runs(self):
        source = main.FrameSource(synthetic_audio(0.001, {50: 0.5}))
        _code, lines, _err = self.run_main(lambda: ("synthetic mic", source))
        self.assertIn("runs: threshold=1 probe=1 probe_gaps=none", lines)

    def test_no_microphone_is_an_error_without_a_verdict(self):
        def opener():
            raise MicUnavailable("access is denied")

        code, lines, err = self.run_main(opener)
        self.assertEqual(code, 1)
        self.assertIn("access is denied", err)
        self.assertFalse(any(line.startswith("VERDICT") for line in lines))


if __name__ == "__main__":
    unittest.main()
