"""Speak a text file: python -m voice.speak --text-file FILE [--engine E] [--timings]"""

import argparse
import json
import pathlib
import sys
import time

from voice.audio import Playback, pick_output
from voice.tts import ENGINES, make_tts


def _ms(seconds):
    return round(seconds * 1000, 1)


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m voice.speak", description=__doc__)
    parser.add_argument("--text-file", required=True, type=pathlib.Path)
    parser.add_argument("--engine", choices=sorted(ENGINES), help="overrides VOICE_TTS")
    parser.add_argument("--timings", action="store_true", help="print one JSON line of timings")
    args = parser.parse_args(argv)

    try:
        text = args.text_file.read_text(encoding="utf-8-sig")
        tts = make_tts(args.engine)
        device, _ = pick_output()
        with Playback(device=device) as playback:
            started = time.perf_counter()
            sentences = tts.speak(text, playback)
            playback.finish()
            total = time.perf_counter() - started
            first = playback.first_audio_at
    except KeyboardInterrupt:
        return 130
    except Exception as error:  # one readable line instead of a traceback
        print(f"voice: {error}", file=sys.stderr)
        return 1

    if args.timings:
        print(json.dumps({
            "engine": tts.name,
            "model_load_ms": round(tts.load_ms, 1),
            "warm_ms": round(tts.warm_ms, 1),
            "first_audio_ms": None if first is None else _ms(first - started),
            "total_ms": _ms(total),
            "sentences": sentences,
        }), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
