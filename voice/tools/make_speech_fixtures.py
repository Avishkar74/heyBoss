"""Write the speech test audio: python -m voice.tools.make_speech_fixtures

SYNTHETIC speech from Piper, not recordings of a person, so passing on these WAVs
says nothing about how well a real voice at a real microphone is understood.
Safe to re-run: the words are fixed, though Piper's samples can differ slightly
from one run to the next.
"""

import json
import sys
import wave

import numpy as np

from voice.audio import resample
from voice.tools.make_clap_fixtures import RATE, TESTS
from voice.tts import make_tts

PHRASES = {"hello.wav": "Hello Nightshift.", "question.wav": "What got rejected?"}
PAD_SECONDS = 0.3


def synthesize(engine, text):
    """16 kHz mono int16 speech with a little silence on both sides."""
    silence = np.zeros(int(PAD_SECONDS * RATE), dtype=np.int16)
    parts = [resample(chunk, rate, RATE) for chunk, rate in engine.stream(text)]
    if not sum(part.size for part in parts):
        raise RuntimeError("Piper produced no audio")
    return np.concatenate([silence, *parts, silence])


def write_wav(path, samples):
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(RATE)
        wav.writeframes(samples.astype("<i2").tobytes())


def main():
    engine = make_tts("piper")
    if engine.name != "piper":  # make_tts falls back to SAPI; these must be Piper
        print(f"voice: Piper is unavailable (got {engine.name}); nothing written", file=sys.stderr)
        return 1
    for name, text in PHRASES.items():
        path = TESTS / name
        write_wav(path, synthesize(engine, text))
        print(json.dumps({"wrote": name, "bytes": path.stat().st_size}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
