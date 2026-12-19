"""Trigger tests on synthetic audio files; no sound hardware is used."""

import contextlib
import io
import os
import pathlib
import sys
import tempfile
import unittest
import wave
from unittest import mock

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from voice import frames, trigger  # noqa: E402
from voice.tools import make_clap_fixtures as fixtures  # noqa: E402


class FakeMic:
    def __init__(self, rates=(16000, 48000), error=OSError("invalid sample rate")):
        self.rates = rates
        self.error = error
        self.closed = 0

    def InputStream(self, samplerate, **_options):
        if samplerate not in self.rates:
            raise self.error
        return self

    def start(self):
        pass

    def read(self, count):
        return np.zeros((count, 1), dtype=np.float32), False

    def stop(self):
        pass

    def close(self):
        self.closed += 1


class FixtureTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._temp = tempfile.TemporaryDirectory(prefix="voice-trigger-")
        cls.temp = pathlib.Path(cls._temp.name)
        fixtures.write_fixtures(cls.temp)

    @classmethod
    def tearDownClass(cls):
        cls._temp.cleanup()

    def path(self, name):
        """The committed WAV, or a freshly generated one if it is not there."""
        committed = fixtures.TESTS / name
        return committed if committed.is_file() else self.temp / name

    def events(self, name):
        return list(trigger.ClapTrigger(frames.wav_frames(self.path(name))))

    def events_for(self, samples):
        path = self.temp / "case.wav"
        fixtures.write_wav(path, samples)
        return list(trigger.ClapTrigger(frames.wav_frames(path)))

    def test_double_clap_fires_once(self):
        events = self.events("double_clap.wav")
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["kind"], "clap")
        self.assertAlmostEqual(events[0]["t"], 2.30, delta=0.05)
        self.assertGreater(events[0]["score"], 0.0)
        self.assertLessEqual(events[0]["score"], 1.0)

    def test_other_sounds_do_not_fire(self):
        for name in ("single_clap.wav", "speech_like.wav", "room_noise.wav"):
            with self.subTest(name=name):
                self.assertEqual(self.events(name), [])

    def test_claps_under_the_ambient_threshold_do_not_fire(self):
        times = (2.005, 2.305)
        # The same quiet claps fire in a quiet room, so only the ambient level differs.
        self.assertEqual(len(self.events_for(
            fixtures.claps(times, 4.0, peak=0.3, noise_rms=0.001))), 1)
        self.assertEqual(self.events_for(
            fixtures.claps(times, 4.0, peak=0.3, noise_rms=0.01)), [])

    def test_triple_clap_fires_once(self):
        self.assertEqual(len(self.events_for(fixtures.claps((2.005, 2.305, 2.605), 5.0))), 1)

    def test_gap_limits(self):
        for gap, expected in ((0.1, 0), (0.2, 1), (0.66, 1), (0.8, 0)):
            with self.subTest(gap=gap):
                samples = fixtures.claps((2.005, 2.005 + gap), 4.0)
                self.assertEqual(len(self.events_for(samples)), expected)

    def test_fires_again_after_the_refractory_period(self):
        samples = fixtures.claps((2.005, 2.305, 4.005, 4.305), 5.0)
        self.assertEqual(len(self.events_for(samples)), 2)

    def test_digital_silence_has_a_threshold(self):
        silence = [np.zeros(frames.FRAME_SAMPLES, dtype=np.float32)] * 150
        detector = trigger.ClapTrigger(silence)
        calibration = detector.calibration()
        self.assertGreater(calibration["ambient"], 0)
        self.assertGreater(calibration["threshold"], 0)
        self.assertEqual(list(detector), [])


class FramesTest(unittest.TestCase):
    def test_48k_stereo_becomes_16k_mono_frames(self):
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder) / "stereo.wav"
            with wave.open(str(path), "wb") as wav:
                wav.setnchannels(2)
                wav.setsampwidth(2)
                wav.setframerate(48000)
                wav.writeframes(np.full(2 * 48000, 1000, dtype="<i2").tobytes())
            result = list(frames.wav_frames(path))
        self.assertEqual(len(result), 50)
        for frame in result:
            self.assertEqual(frame.shape, (320,))
            self.assertEqual(frame.dtype, np.float32)
        self.assertAlmostEqual(float(result[0][0]), 1000 / 32768, places=6)

    def test_mic_closes_the_stream(self):
        for rates in ((16000,), (48000,)):
            with self.subTest(rates=rates):
                mic = FakeMic(rates)
                source = frames.mic_frames(backend=mic)
                self.assertEqual(next(source).shape, (320,))
                before = mic.closed
                source.close()
                self.assertEqual(mic.closed, before + 1)

    def test_mic_privacy_error(self):
        mic = FakeMic(rates=(), error=OSError("Access is denied"))
        with self.assertRaisesRegex(frames.MicUnavailable, "privacy.*--wav"):
            next(frames.mic_frames(backend=mic))


class MakeTriggerTest(unittest.TestCase):
    def test_hotkey_is_the_default(self):
        with mock.patch.dict(os.environ, {}, clear=True), \
                mock.patch.object(trigger, "HotkeyTrigger") as hotkey, \
                mock.patch.object(trigger, "ClapTrigger") as clap:
            self.assertIs(trigger.make_trigger(None, []), hotkey.return_value)
        clap.assert_not_called()

    def test_env_selects_the_trigger(self):
        with mock.patch.object(trigger, "HotkeyTrigger") as hotkey, \
                mock.patch.dict(os.environ, {"VOICE_TRIGGER": "HOTKEY"}):
            self.assertIs(trigger.make_trigger(None, []), hotkey.return_value)

    def test_wakeword_without_openwakeword(self):
        errors = io.StringIO()
        absent = {"openwakeword": None, "openwakeword.model": None}
        with mock.patch.dict(sys.modules, absent), \
                mock.patch.dict(os.environ, {"VOICE_TRIGGER": "wakeword",
                                             "VOICE_EXPERIMENTAL_AUDIO_TRIGGER": "1"}), \
                contextlib.redirect_stderr(errors):
            with self.assertRaises(trigger.TriggerUnavailable):
                trigger.WakeWordTrigger([])
            chosen = trigger.make_trigger(None, [])
        self.assertEqual(chosen.name, "clap")
        self.assertIn("openwakeword", errors.getvalue())


if __name__ == "__main__":
    unittest.main()
