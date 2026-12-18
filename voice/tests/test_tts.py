import contextlib
import io
import os
import pathlib
import sys
import threading
import unittest
from unittest import mock

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from voice import audio, tts  # noqa: E402


class FakeStream:
    def __init__(self, gate=None):
        self.written = []
        self.aborted = False
        self.entered = threading.Event()
        self._gate = gate

    def start(self):
        pass

    def write(self, data):
        self.written.append(np.array(data))
        self.entered.set()
        if self._gate is not None:
            self._gate.wait(5)

    def stop(self):
        pass

    def abort(self):
        self.aborted = True

    def close(self):
        pass


class FakeTts(tts.Tts):
    name = "fake"

    def stream(self, text):
        for number, _ in enumerate(tts.split_sentences(text), start=1):
            yield np.full(10, number, dtype=np.int16), 22050


def device(index, name, out_channels=2, in_channels=0, default_output=False):
    return {"index": index, "name": name, "in_channels": in_channels,
            "out_channels": out_channels, "default_input": False,
            "default_output": default_output}


class SplitSentencesTest(unittest.TestCase):
    def test_punctuation_and_newlines(self):
        self.assertEqual(
            tts.split_sentences('One. Two!  "Three?" Version 3.14 stays\nwhole... yes'),
            ["One.", "Two!", '"Three?"', "Version 3.14 stays", "whole...", "yes"])

    def test_blank_text(self):
        self.assertEqual(tts.split_sentences(" \n\n "), [])


class MakeTtsTest(unittest.TestCase):
    def test_missing_piper_files_fall_back_to_sapi(self):
        errors = io.StringIO()
        with mock.patch.object(tts, "PIPER_MODEL", ROOT / "no-such-voice.onnx"), \
                mock.patch.dict(os.environ, {}, clear=True), \
                contextlib.redirect_stderr(errors):
            engine = tts.make_tts()
        self.assertEqual(engine.name, "sapi")
        self.assertIsInstance(engine, tts.Sapi)
        self.assertEqual(len(errors.getvalue().splitlines()), 1)

    def test_voice_tts_selects_the_engine(self):
        for name in ("piper", "edge", "sapi"):
            with self.subTest(name=name):
                factories = {key: mock.Mock(name=key) for key in tts.ENGINES}
                with mock.patch.dict(tts.ENGINES, factories), \
                        mock.patch.dict(os.environ, {"VOICE_TTS": name.upper()}):
                    engine = tts.make_tts()
                self.assertIs(engine, factories[name].return_value)
                for key, factory in factories.items():
                    self.assertEqual(factory.called, key == name)

    def test_make_tts_warms_piper_once_and_discards_the_audio(self):
        engine = tts.PiperStream.__new__(tts.PiperStream)
        engine._voice = mock.Mock()
        engine._voice.synthesize.return_value = [
            mock.Mock(audio_int16_array=np.zeros(10, dtype=np.int16), sample_rate=22050)]
        with mock.patch.dict(tts.ENGINES, {"piper": lambda: engine}):
            self.assertIs(tts.make_tts("piper"), engine)
        engine._voice.synthesize.assert_called_once_with(tts.WARM_TEXT)
        self.assertGreaterEqual(engine.warm_ms, 0)

    def test_edge_without_edge_tts(self):
        with mock.patch.dict(sys.modules, {"edge_tts": None}):
            with self.assertRaises(tts.TtsUnavailable):
                tts.EdgeTts()


class PlaybackTest(unittest.TestCase):
    def test_plays_chunks_in_order(self):
        stream = FakeStream()
        with audio.Playback(stream_factory=lambda rate, dev: stream) as playback:
            self.assertEqual(FakeTts().speak("A. B. C.", playback), 3)
            self.assertTrue(playback.finish(5))
            self.assertIsNotNone(playback.first_audio_at)
            self.assertIsNotNone(playback.last_end)
        self.assertEqual([int(chunk[0]) for chunk in stream.written], [1, 2, 3])

    def test_stop_drops_the_rest(self):
        gate = threading.Event()
        stream = FakeStream(gate)
        with audio.Playback(stream_factory=lambda rate, dev: stream) as playback:
            generation = playback.generation
            for number in (1, 2, 3):
                playback.put(np.full(10, number, dtype=np.int16), 22050)
            self.assertTrue(stream.entered.wait(5))
            playback.stop()
            playback.put(np.full(10, 4, dtype=np.int16), 22050, generation)
            gate.set()
            self.assertTrue(playback.finish(5))
        self.assertEqual([int(chunk[0]) for chunk in stream.written], [1])
        self.assertTrue(stream.aborted)

    def test_refused_rate_is_resampled(self):
        stream = FakeStream()

        def factory(rate, dev):
            if rate != 48000:
                raise OSError("invalid sample rate")
            return stream

        audio.play(np.zeros(16000, dtype=np.int16), 16000, stream_factory=factory)
        self.assertEqual(sum(chunk.size for chunk in stream.written), 48000)


class ResampleTest(unittest.TestCase):
    def test_output_length(self):
        samples = np.zeros(22050, dtype=np.int16)
        for target in (16000, 22050, 44100, 48000):
            with self.subTest(target=target):
                out = audio.resample(samples, 22050, target)
                self.assertEqual(out.size, target)
                self.assertEqual(out.dtype, np.int16)


class PickOutputTest(unittest.TestCase):
    DEVICES = [
        device(0, "Microphone (Realtek)", out_channels=0, in_channels=2),
        device(1, "Speakers (Realtek)", default_output=True),
        device(2, "Headphones (USB Audio)"),
    ]

    def test_substring_env_and_default(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(audio.pick_output("usb", self.DEVICES), (2, "Headphones (USB Audio)"))
            self.assertEqual(audio.pick_output(devices=self.DEVICES), (1, "Speakers (Realtek)"))
        with mock.patch.dict(os.environ, {"VOICE_OUTPUT_DEVICE": "HEADPHONES"}):
            self.assertEqual(audio.pick_output(devices=self.DEVICES)[0], 2)

    def test_unmatched_or_input_only_name_uses_the_default(self):
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(audio.pick_output("microphone", self.DEVICES)[0], 1)


if __name__ == "__main__":
    unittest.main()
