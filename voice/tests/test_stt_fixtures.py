"""Whisper on synthetic fixtures (Piper), not recorded speech.

Needs faster-whisper, the model in voice/models/whisper and the WAVs written by
python -m voice.tools.make_speech_fixtures. Anything missing is a failure, never a skip.
"""

import pathlib
import re
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from voice import stt  # noqa: E402

TESTS = pathlib.Path(__file__).resolve().parent


class SpeechFixtureTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = stt.Transcriber()

    def heard(self, name):
        text = self.model.transcribe(stt.read_wav(TESTS / name))
        return re.sub(r"[^a-z0-9\s]", "", text.lower())

    def test_hello(self):
        self.assertIn("hello", self.heard("hello.wav"))

    def test_question(self):
        self.assertIn("reject", self.heard("question.wav"))


if __name__ == "__main__":
    unittest.main()
