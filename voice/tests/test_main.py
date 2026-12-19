"""Sidecar and live-test logic with fakes; no sound hardware and no models."""

import contextlib
import io
import json
import pathlib
import shutil
import sys
import tempfile
import threading
import unittest
from unittest import mock

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from voice import live_test, main, stt, trigger  # noqa: E402
from voice.frames import FRAME_SAMPLES, MicUnavailable  # noqa: E402


def silent_frames(count):
    return [np.zeros(FRAME_SAMPLES, dtype=np.float32) for _ in range(count)]


class FakePlayback:
    def __init__(self):
        self.generation = 0
        self.quiet = True

    def put(self, _chunk, _rate, _generation=None):
        self.quiet = False

    def finish(self):
        return True

    def stop(self):
        self.generation += 1

    def wait_quiet(self, _ms=300):
        self.quiet = True

    def close(self):
        pass


class FakeTts:
    name = "piper"

    def __init__(self):
        self.said = []

    def stream(self, text):
        self.said.append(text)
        yield np.zeros(10, dtype=np.int16), 22050


class FakeTrigger:
    def __init__(self, name="clap", events=(), playback=None):
        self.name = name
        self.events = list(events)
        self.playback = playback
        self.armed_quiet = []
        self.on_arm = None

    def __iter__(self):
        if self.playback is not None:
            self.armed_quiet.append(self.playback.quiet)
        if self.on_arm is not None:
            self.on_arm()
        while self.events:
            yield self.events.pop(0)

    def close(self):
        pass


class FakeTranscriber:
    def transcribe(self, _samples):
        return "what got rejected"


def no_mic():
    raise MicUnavailable("access is denied")


def no_hotkey():
    raise trigger.TriggerUnavailable("ctrl+alt+j is taken")


class SidecarTest(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.tts = FakeTts()
        self.playback = FakePlayback()
        self.reactions = {}

    def emit(self, event):
        self.events.append(event)
        reaction = self.reactions.get(event["ev"])
        if reaction is not None:
            reaction(event)

    def sidecar(self, **options):
        defaults = {
            "opener": lambda: ("fake mic", main.FrameSource(silent_frames(10))),
            "hotkey": lambda: FakeTrigger("hotkey"),
            "trigger_factory": lambda _name, _source: FakeTrigger(),
            "transcriber_factory": FakeTranscriber,
            "capture": lambda _source: np.ones(10, dtype=np.float32),
        }
        defaults.update(options)
        return main.Sidecar(self.emit, self.tts, self.playback, **defaults)

    def run_sidecar(self, app):
        errors = io.StringIO()
        results, failures = [], []

        def run():
            try:
                results.append(app.run())
            except BaseException as error:  # re-raised on the test thread
                failures.append(error)

        thread = threading.Thread(target=run, name="sidecar-under-test", daemon=True)
        with contextlib.redirect_stderr(errors):
            thread.start()
            thread.join(5)
            if thread.is_alive():
                app.close_input()
                thread.join(0.5)
                self.fail("the sidecar did not exit within 5 s; events so far: "
                          f"{self.names()}")
        app.close()
        if failures:
            raise failures[0]
        self.assertEqual(results, [0])
        return errors.getvalue()

    def names(self):
        return [event["ev"] for event in self.events]

    def of(self, name):
        return [event for event in self.events if event["ev"] == name]

    def test_missing_mic_falls_back_to_the_hotkey_and_says_so_once(self):
        app = self.sidecar(opener=no_mic)
        # A second briefing must not repeat the fallback line.
        app.submit({"cmd": "briefing", "id": "a", "text": "One.", "listen": True})
        app.submit({"cmd": "briefing", "id": "b", "text": "Two.", "listen": True})
        self.reactions["done"] = lambda event: event["id"] == "b" and app.close_input()
        errors = self.run_sidecar(app)
        degraded = self.of("degraded")
        self.assertEqual([(d["where"], d["fallback"]) for d in degraded], [("mic", "hotkey")])
        self.assertEqual(self.of("ready")[0]["trigger"], "hotkey")
        self.assertLess(self.names().index("degraded"), self.names().index("ready"))
        self.assertEqual(self.tts.said, [main.MIC_LINE, "One.", "Two."])
        self.assertEqual(self.of("question"), [])
        self.assertEqual(len(errors.splitlines()), 1)

    def test_missing_hotkey_too_degrades_to_commands_only(self):
        app = self.sidecar(opener=no_mic, hotkey=no_hotkey)
        self.reactions["ready"] = lambda _event: app.submit({"cmd": "speak", "text": "Hi."})
        self.playback.finish = lambda: self.tts.said[-1] == "Hi." and app.close_input()
        self.run_sidecar(app)
        self.assertEqual([(d["where"], d["fallback"]) for d in self.of("degraded")],
                         [("mic", "hotkey"), ("trigger", "stdin")])
        self.assertEqual(self.of("ready")[0]["trigger"], "stdin")
        self.assertEqual(self.tts.said, [main.DEAF_LINE, "Hi."])

    def test_missing_stt_reads_the_briefing_and_skips_the_followup(self):
        def missing():
            raise stt.SttUnavailable("no model")

        app = self.sidecar(transcriber_factory=missing)
        app.submit({"cmd": "briefing", "id": "a", "text": "One.", "listen": True})
        self.reactions["done"] = lambda _event: app.close_input()
        self.run_sidecar(app)
        self.assertEqual(self.of("degraded")[0]["where"], "stt")
        self.assertEqual(self.tts.said, [main.STT_LINE, "One."])
        self.assertEqual(self.of("question"), [])

    def test_briefing_question_answer_done_in_order(self):
        app = self.sidecar()
        app.submit({"cmd": "briefing", "id": "a", "text": "Brief.", "listen": True})
        self.reactions["question"] = lambda _event: app.submit(
            {"cmd": "answer", "id": "a", "text": "Answer."})
        self.reactions["done"] = lambda _event: app.close_input()
        self.run_sidecar(app)
        self.assertEqual(self.names(), ["ready", "speaking", "question", "done"])
        self.assertEqual(self.of("question")[0]["text"], "what got rejected")
        self.assertEqual(self.tts.said, ["Brief.", "Answer."])

    def test_unanswered_question_gets_the_unknown_line(self):
        app = self.sidecar(answer_timeout=0.05)
        app.submit({"cmd": "briefing", "id": "a", "text": "Brief.", "listen": True})
        self.reactions["done"] = lambda _event: app.close_input()
        self.run_sidecar(app)
        self.assertEqual(self.tts.said, ["Brief.", "I don't have that."])
        self.assertEqual(self.names()[-1], "done")

    def test_listener_is_only_armed_when_playback_is_quiet(self):
        detector = FakeTrigger(events=[{"kind": "clap", "score": 0.9}], playback=self.playback)
        app = self.sidecar(
            wanted="clap", experimental=True,
            opener=lambda: ("fake mic", main.FrameSource(silent_frames(10), live=False)),
            trigger_factory=lambda _name, _source: detector)
        self.reactions["trigger"] = lambda _event: app.submit(
            {"cmd": "briefing", "id": "a", "text": "Brief."})
        # The second arm follows the spoken briefing. The trigger has nothing left
        # by then, so the sidecar would idle until its input closes: close it there.
        detector.on_arm = lambda: len(detector.armed_quiet) == 2 and app.close_input()
        self.playback.quiet = False
        self.run_sidecar(app)
        self.assertEqual(detector.armed_quiet, [True, True])
        self.assertEqual(self.tts.said, ["Brief."])
        self.assertEqual(self.of("trigger"), [{"ev": "trigger", "kind": "clap", "score": 0.9}])

    def test_stop_before_a_briefing_is_handled_silences_it(self):
        app = self.sidecar()
        app.submit({"cmd": "briefing", "id": "a", "text": "Brief.", "listen": True})
        app.submit({"cmd": "stop"})
        self.reactions["done"] = lambda _event: app.close_input()
        self.run_sidecar(app)
        self.assertEqual(self.tts.said, [])
        self.assertEqual(self.names(), ["ready", "done"])

    def test_exits_when_stdin_closes(self):
        app = self.sidecar()
        main.read_commands(io.BytesIO(b"not json\n"), app)
        self.run_sidecar(app)
        self.assertEqual(self.of("error")[0]["where"], "protocol")


class SourceTest(unittest.TestCase):
    def test_interrupted_source_carries_on_later(self):
        source = main.FrameSource(silent_frames(3))
        source.interrupt = lambda: True
        self.assertEqual(list(source), [])
        source.interrupt = None
        self.assertEqual(len(list(source)), 3)
        self.assertTrue(source.exhausted)

    def test_silent_microphone_is_unavailable(self):
        with self.assertRaisesRegex(MicUnavailable, "digital silence"):
            main.FrameSource(silent_frames(main.SILENT_MIC_FRAMES), live=True)

    def test_clap_event_carries_the_onset_stamp(self):
        source = main.FrameSource(
            main.wav_frames(main.TESTS_DIR / "double_clap.wav"))
        events = list(trigger.ClapTrigger(source))
        self.assertIsInstance(events[0]["onset_stamp"], float)


class CaptureTest(unittest.TestCase):
    @staticmethod
    def probabilities(first, last):
        """Speech between two sample positions."""
        def run(samples):
            starts = np.arange(samples.size // stt.VAD_WINDOW) * stt.VAD_WINDOW
            return ((starts >= first) & (starts < last)).astype(float)

        return run

    def test_ends_after_800_ms_of_silence(self):
        samples = stt.capture_question(
            silent_frames(600), speech_probs=self.probabilities(16000, 32000))
        self.assertAlmostEqual(samples.size / 16000, 2.8, delta=0.15)

    def test_gives_up_after_5_seconds_without_speech(self):
        frames = iter(silent_frames(600))
        samples = stt.capture_question(frames, speech_probs=self.probabilities(0, 0))
        self.assertEqual(samples.size, 0)
        self.assertEqual(len(list(frames)), 600 - 250)


class SelfTestTest(unittest.TestCase):
    class Speaker:
        name = "piper"

        def speak(self, _text, playback):
            playback.put(np.zeros(10, dtype=np.int16), 22050)

    def run_self_test(self, wavs):
        """(exit code, verdict) with only the named speech fixtures present."""
        clap = main.TESTS_DIR / "double_clap.wav"
        out, errors = io.StringIO(), io.StringIO()
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            shutil.copy(clap, folder / clap.name)
            for name in wavs:  # any readable WAV: the transcriber is a fake
                shutil.copy(clap, folder / name)
            with mock.patch.object(main, "TESTS_DIR", folder), \
                    mock.patch.object(main, "make_tts", lambda _name: self.Speaker()), \
                    mock.patch.object(main.stt, "Transcriber", FakeTranscriber), \
                    contextlib.redirect_stderr(errors):
                code = main.self_test(out)
        return code, json.loads(out.getvalue())

    def test_passes_with_both_speech_fixtures(self):
        code, verdict = self.run_self_test(("hello.wav", "question.wav"))
        self.assertEqual((code, verdict["self_test"]), (0, "pass"))

    def test_a_missing_speech_fixture_fails(self):
        for present, missing in (("hello.wav", "question.wav"), ("question.wav", "hello.wav")):
            code, verdict = self.run_self_test((present,))
            self.assertEqual((code, verdict["self_test"]), (1, "fail"))
            self.assertEqual(verdict["checks"][missing], "fail")
            self.assertEqual(verdict["checks"][present], "pass")


class NullSinkTest(unittest.TestCase):
    def test_off_unless_asked_for(self):
        self.assertFalse(main.parse_args([]).null_sink)
        self.assertTrue(main.parse_args(["--null-sink"]).null_sink)

    def test_null_sink_touches_no_device_and_still_plays_everything(self):
        streams = []

        class Recorded(main._NullStream):
            def __init__(self):
                super().__init__()
                streams.append(self)

        def forbidden():
            raise AssertionError("--null-sink looked for a speaker")

        events = []
        with mock.patch.object(main, "pick_output", forbidden), \
                mock.patch.object(main, "_NullStream", Recorded):
            playback, name = main.open_output(main.parse_args(["--null-sink"]), events.append)
            with playback:
                playback.put(np.ones(2205, dtype=np.int16), 22050)
                self.assertTrue(playback.finish(timeout=5))
                # the state machine still sees that audio was played and has ended
                self.assertIsNotNone(playback.first_audio_at)
                self.assertIsNotNone(playback.last_end)
        self.assertEqual(name, "null")
        self.assertEqual(sum(stream.samples for stream in streams), 2205)
        self.assertEqual(events, [])

    def test_without_it_the_picked_speaker_is_used(self):
        with mock.patch.object(main, "pick_output", lambda: (3, "speakers")), \
                mock.patch.object(main, "Playback") as playback_class:
            playback, name = main.open_output(main.parse_args([]), self.fail)
        playback_class.assert_called_once_with(device=3)
        self.assertIs(playback, playback_class.return_value)
        self.assertEqual(name, "speakers")


class EvaluateTest(unittest.TestCase):
    def test_pass_and_fail(self):
        status, median, line = live_test.evaluate([900, 1000, 1100, 4000, 800], "clap")
        self.assertEqual((status, median), ("PASS", 1000))
        self.assertEqual(line, "RESULT: PASS (median 1000 ms < 1500 ms)")
        self.assertEqual(live_test.evaluate([1500] * 5, "clap")[2],
                         "RESULT: FAIL (median 1500 ms >= 1500 ms)")
        self.assertEqual(live_test.evaluate([1499.6] * 5, "clap")[2],
                         "RESULT: PASS (median 1499 ms < 1500 ms)")

    def test_four_rounds_never_pass(self):
        for kind in ("clap", "hotkey"):
            status, _median, line = live_test.evaluate([1, 1, 1, 1], kind)
            self.assertEqual(status, "INCOMPLETE")
            self.assertEqual(line, "RESULT: INCOMPLETE (4 of 5 rounds)")
        self.assertEqual(live_test.evaluate([], "clap")[:2], ("INCOMPLETE", None))

    def test_hotkey_never_claims_the_clap(self):
        self.assertEqual(live_test.evaluate([100] * 5, "hotkey")[2],
                         "RESULT: PASS (hotkey, not clap)")
        self.assertEqual(live_test.evaluate([2000] * 5, "hotkey")[0], "FAIL")


if __name__ == "__main__":
    unittest.main()
