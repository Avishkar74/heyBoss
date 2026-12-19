"""The audio triggers are parked: off unless opted into. No sound hardware and no models.

The speech fixtures are SYNTHETIC (Piper speech, noise, and in wake_and_ask.wav a double
clap of noise bursts), so the counts here say nothing about a real voice or room.
"""

import contextlib
import io
import os
import pathlib
import sys
import threading
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from voice import live_test, main, trigger  # noqa: E402
from voice.frames import FRAME_SAMPLES, SAMPLE_RATE, MicUnavailable, wav_frames  # noqa: E402

REFUSED = ("clap is experimental and disabled by default; "
           "pass --experimental-audio-trigger to try it")
OPT_IN = "VOICE_EXPERIMENTAL_AUDIO_TRIGGER"
SPEECH = ("speech_like.wav", "question.wav", "hello.wav", "wake_and_ask.wav")
PROBE_THRESHOLD = 0.004
CLAP_AT = 2.30  # the second clap of wake_and_ask.wav, its one deliberate wake


class Hotkey:
    name = "hotkey"

    def __iter__(self):
        return iter(())

    def close(self):
        pass


def frames_of(name):
    return list(wav_frames(main.TESTS_DIR / name))


def taken_hotkey():
    raise trigger.TriggerUnavailable("ctrl+alt+j is taken")


class ParkedTest(unittest.TestCase):
    def setUp(self):
        environment = mock.patch.dict(os.environ, {}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.degraded = []
        self.clap = self.spy("ClapTrigger")
        self.wakeword = self.spy("WakeWordTrigger")

    def spy(self, name):
        patcher = mock.patch.object(trigger, name)
        spy = patcher.start()
        self.addCleanup(patcher.stop)
        spy.return_value.name = "clap" if name == "ClapTrigger" else "wakeword"
        spy.return_value.calibration.return_value = {"ambient": 0.001, "threshold": 0.02}
        return spy

    def build(self, *args, **options):
        options.setdefault("opener", lambda: ("fake mic", main.FrameSource([])))
        options.setdefault("hotkey", Hotkey)
        return main.build_listener(
            *args, degraded=lambda *step: self.degraded.append(step), **options)

    def assert_no_audio_trigger(self):
        self.clap.assert_not_called()
        self.wakeword.assert_not_called()

    def test_default_is_the_hotkey_and_builds_no_audio_trigger(self):
        factory = mock.Mock()
        for options in ({}, {"trigger_factory": factory}):
            listener = self.build(**options)
            self.assertEqual(listener.kind, "hotkey")
        factory.assert_not_called()
        self.assert_no_audio_trigger()
        self.assertEqual(self.degraded, [])

    def test_variable_without_the_opt_in_is_refused(self):
        for wanted in ("clap", "wakeword"):
            with self.subTest(wanted=wanted), mock.patch.dict(os.environ, {"VOICE_TRIGGER": wanted}):
                self.degraded.clear()
                factory = mock.Mock()
                self.assertEqual(self.build(trigger_factory=factory).kind, "hotkey")
                self.assertEqual(self.degraded, [("trigger", REFUSED, "hotkey")])
                factory.assert_not_called()
                errors = io.StringIO()
                with contextlib.redirect_stderr(errors), \
                        mock.patch.object(trigger, "HotkeyTrigger") as hotkey:
                    self.assertIs(trigger.make_trigger(None, []), hotkey.return_value)
                self.assertEqual(errors.getvalue(), f"voice: {REFUSED}\n")
        self.assert_no_audio_trigger()

    def serve(self, argv):
        """(events, stderr) of the sidecar as _serve builds it, stopped after ready."""
        events, apps = [], []
        real = main.Sidecar

        def sidecar(emit, tts, playback, **options):
            options.update(hotkey=Hotkey, transcriber_factory=mock.Mock,
                           opener=lambda: ("fake mic", main.FrameSource(frames_of("hello.wav"))))
            apps.append(real(emit, tts, playback, **options))
            return apps[0]

        def emit(event):
            events.append(event)
            if event["ev"] == "ready":
                apps[0].close_input()

        errors = io.StringIO()
        tts = mock.Mock()
        tts.name = "piper"
        with mock.patch.object(main, "Sidecar", sidecar), \
                mock.patch.object(main, "make_tts", lambda: tts), \
                mock.patch.object(main, "read_commands"), \
                mock.patch.object(main, "open", create=True), \
                mock.patch.object(main.sys, "stdin"), \
                contextlib.redirect_stderr(errors):
            self.assertEqual(main._serve(main.parse_args(["--null-sink", *argv]), emit), 0)
        return events, errors.getvalue()

    def test_flag_without_the_opt_in_is_refused_in_the_event_and_on_stderr(self):
        for argv in (["--trigger", "clap"], ["--trigger", "wakeword"]):
            with self.subTest(argv=argv):
                events, errors = self.serve(argv)
                self.assertEqual(events[0], {"ev": "degraded", "where": "trigger",
                                             "reason": REFUSED, "fallback": "hotkey"})
                self.assertEqual(events[1]["trigger"], "hotkey")
                self.assertIn(REFUSED, errors)
        self.assert_no_audio_trigger()

    def test_either_opt_in_reaches_the_sidecar(self):
        for argv, variables in ((["--trigger", "clap", "--experimental-audio-trigger"], {}),
                                (["--trigger", "clap"], {OPT_IN: "1"})):
            with self.subTest(argv=argv), mock.patch.dict(os.environ, variables):
                events, _errors = self.serve(argv)
                self.assertEqual([event["ev"] for event in events], ["ready"])
                self.assertEqual(events[0]["trigger"], "clap")

    def test_only_the_value_one_opts_in(self):
        for value in ("", "0", "true"):
            with mock.patch.dict(os.environ, {OPT_IN: value}):
                self.assertFalse(trigger.audio_opt_in())

    def test_hotkey_failure_is_commands_only_never_the_clap(self):
        def no_mic():
            raise MicUnavailable("access is denied")

        for variables in ({}, {OPT_IN: "1"}):
            with mock.patch.dict(os.environ, variables):
                self.degraded.clear()
                listener = self.build(hotkey=taken_hotkey)
                self.assertEqual((listener.kind, listener.trigger), ("stdin", None))
                self.assertIsNotNone(listener.source)  # questions can still be heard
                self.assertEqual(self.degraded,
                                 [("trigger", "ctrl+alt+j is taken", "stdin")])
                self.assertEqual(self.build(hotkey=taken_hotkey, opener=no_mic).kind, "stdin")
        with mock.patch.object(trigger, "HotkeyTrigger", taken_hotkey):
            with self.assertRaises(trigger.TriggerUnavailable):
                trigger.make_trigger(None, [])
        self.assert_no_audio_trigger()

    def test_missing_microphone_does_not_change_the_default_trigger(self):
        def no_mic():
            raise MicUnavailable("access is denied")

        self.assertEqual(self.build(opener=no_mic).kind, "hotkey")
        self.assert_no_audio_trigger()

    def test_with_the_opt_in_the_audio_triggers_are_built_as_before(self):
        for wanted, spy in (("clap", self.clap), ("wakeword", self.wakeword)):
            for options, variables in (({"experimental": True}, {}), ({}, {OPT_IN: "1"})):
                with self.subTest(wanted=wanted, options=options), \
                        mock.patch.dict(os.environ, variables):
                    spy.reset_mock()
                    listener = self.build(wanted, **options)
                    self.assertEqual(listener.kind, wanted)
                    spy.assert_called_once_with(listener.source)
                    self.assertEqual(listener.calibration["threshold"], 0.02)
        self.assertEqual(self.degraded, [])

    def test_live_test_says_it_is_experimental_and_opts_in(self):
        out = io.StringIO()
        with mock.patch.object(live_test, "make_tts"), \
                mock.patch.object(live_test, "Playback"), \
                mock.patch.object(live_test, "output_device", lambda _report: (None, "none")), \
                mock.patch.object(live_test, "build_listener",
                                  side_effect=KeyboardInterrupt) as build, \
                contextlib.redirect_stdout(out):
            self.assertEqual(live_test.main([]), 130)
        self.assertEqual(out.getvalue().splitlines()[0],
                         "EXPERIMENTAL: the clap trigger is parked and off by default")
        self.assertIs(build.call_args.kwargs["experimental"], True)


class SpeechTest(unittest.TestCase):
    """Measured on the speech fixtures."""

    def setUp(self):
        environment = mock.patch.dict(os.environ, {}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)

    def test_default_path_fires_nothing_and_the_trigger_reads_no_frame(self):
        for name in SPEECH:
            with self.subTest(fixture=name):
                pulled, events = [], []

                def counted(frames):
                    for frame in frames:
                        pulled.append(1)
                        yield frame

                source = main.FrameSource(counted(frames_of(name)))
                tts = mock.Mock()
                tts.name = "piper"
                app = main.Sidecar(
                    events.append, tts, mock.Mock(), hotkey=Hotkey,
                    opener=lambda: ("wav", source), transcriber_factory=mock.Mock)
                stopper = threading.Timer(0.4, app.close_input)
                stopper.start()
                with mock.patch.object(trigger, "ClapTrigger", side_effect=AssertionError), \
                        mock.patch.object(trigger, "WakeWordTrigger", side_effect=AssertionError):
                    self.assertEqual(app.run(), 0)
                stopper.join()
                app.close()
                self.assertEqual([event["ev"] for event in events], ["ready"])
                self.assertEqual(events[0]["trigger"], "hotkey")
                self.assertEqual(len(pulled), 0)

    def clap_events(self, frames, **options):
        return [event["t"] for event in trigger.ClapTrigger(frames, **options)]

    def test_opted_in_clap_at_the_current_constants(self):
        for name in SPEECH:
            with self.subTest(fixture=name):
                listener = main.build_listener(
                    "clap", self.fail, experimental=True,
                    opener=lambda: ("wav", main.FrameSource(frames_of(name))))
                times = [event["t"] for event in listener.trigger]
                print(f"\nparked {name} threshold=current: triggers={len(times)} at={times}")
                # wake_and_ask.wav starts with a real double clap; nothing else may wake.
                self.assertEqual(times, [CLAP_AT] if name == "wake_and_ask.wav" else [])

    def test_the_speech_after_the_clap_does_not_fire(self):
        frames = frames_of("wake_and_ask.wav")
        second = SAMPLE_RATE // FRAME_SAMPLES  # frames per second
        without_claps = frames[:2 * second] + frames[int((CLAP_AT + 0.05) * second):]
        for options in ({}, {"abs_min": PROBE_THRESHOLD}):
            self.assertEqual(self.clap_events(without_claps, **options), [])

    def test_opted_in_clap_at_the_probe_level(self):
        # abs_min is only a floor: k * ambient stays above it on fixtures with a noisy room.
        # k=0 makes the threshold exactly 0.004, which is at those rooms' own noise level.
        for label, options, wake in (
                ("abs_min=0.004", {"abs_min": PROBE_THRESHOLD}, [CLAP_AT]),
                ("exactly 0.004", {"abs_min": PROBE_THRESHOLD, "k": 0.0}, [])):
            for name in SPEECH:
                with self.subTest(fixture=name, threshold=label):
                    times = self.clap_events(frames_of(name), **options)
                    threshold = trigger.ClapTrigger(
                        frames_of(name), **options).calibration()["threshold"]
                    print(f"\nparked {name} {label} (threshold={threshold:.4f}): "
                          f"triggers={len(times)}")
                    self.assertEqual(times, wake if name == "wake_and_ask.wav" else [])


if __name__ == "__main__":
    unittest.main()
