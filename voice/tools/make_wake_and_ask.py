"""Write the end-to-end audio: python -m voice.tools.make_wake_and_ask

voice/tests/wake_and_ask.wav is SYNTHETIC (clap noise bursts plus Piper speech),
not recordings, so passing on it says nothing about a real clap, voice or room.
In order: 2 s of room noise, a double clap, 1.2 s of quiet, the speech of
voice/tests/question.wav, 2 s of silence. 16 kHz mono 16-bit.

How it meets the sidecar with --wav: a file is read on demand, not in real time,
so nothing in it is used up while the sidecar is speaking. The listener reads the
file up to the end of the second clap; the chime and the briefing are then spoken
while the read position stays put; the question capture carries on from there. The
1.2 s of quiet therefore does not have to cover any speech. It only has to keep
the question well inside the 5 s the capture waits for someone to start, and the
final 2 s is longer than the 0.8 s of silence that ends the capture.

The clap is heard before the briefing command arrives only because the clap sits
just after the 2 s of calibration, so the listener reaches it at once.
"""

import json
import sys
import wave

import numpy as np

from voice.tools.make_clap_fixtures import (CLAP_GAP, FIRST_CLAP, RATE, TESTS, claps,
                                            write_wav)

NAME = "wake_and_ask.wav"
CLAP_SECONDS = 0.005
QUIET_SECONDS = 1.2
TAIL_SECONDS = 2.0


def read_speech(path):
    """Float samples of a 16 kHz mono 16-bit WAV, on write_wav's scale."""
    with wave.open(str(path), "rb") as wav:
        shape = (wav.getframerate(), wav.getnchannels(), wav.getsampwidth())
        if shape != (RATE, 1, 2):
            raise ValueError(f"{path.name} is not 16 kHz mono 16-bit")
        data = wav.readframes(wav.getnframes())
    return np.frombuffer(data, dtype="<i2") / 32767


def wake_and_ask(speech):
    second_clap_end = FIRST_CLAP + CLAP_GAP + CLAP_SECONDS
    wake = claps((FIRST_CLAP, FIRST_CLAP + CLAP_GAP), second_clap_end + QUIET_SECONDS)
    return np.concatenate((wake, speech, np.zeros(int(TAIL_SECONDS * RATE))))


def main():
    path = TESTS / NAME
    try:
        speech = read_speech(TESTS / "question.wav")
    except (OSError, ValueError, wave.Error) as error:
        print(f"voice: cannot read question.wav ({error}); nothing written", file=sys.stderr)
        return 1
    write_wav(path, wake_and_ask(speech))
    print(json.dumps({"wrote": path.name, "bytes": path.stat().st_size}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
