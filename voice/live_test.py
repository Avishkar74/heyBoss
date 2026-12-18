"""The live acceptance measurement: python -m voice.live_test

Five double claps; for each, the time from the second clap to the first speech
audio. Writes voice/live_test_result.json. No audio content is printed or stored.
"""

import datetime
import json
import pathlib
import queue
import statistics
import sys
import time

from voice.audio import CHIME_RATE, Playback, chime_samples
from voice.main import QUIET_MS, build_listener, output_device, pump, short_reason
from voice.tts import make_tts, split_sentences

ROUNDS = 5
LIMIT_MS = 1500
WINDOW_SECONDS = 60.0
BRIEFING = pathlib.Path(__file__).with_name("tests") / "briefing.txt"
RESULT = pathlib.Path(__file__).with_name("live_test_result.json")


def evaluate(times_ms, kind):
    """(status, median or None, the final line) for the clap-to-audio times."""
    median = statistics.median(times_ms) if times_ms else None
    if len(times_ms) < ROUNDS:
        return "INCOMPLETE", median, f"RESULT: INCOMPLETE ({len(times_ms)} of {ROUNDS} rounds)"
    shown = int(median)  # rounded down, so the printed number agrees with the verdict
    if median >= LIMIT_MS:
        return "FAIL", median, f"RESULT: FAIL (median {shown} ms >= {LIMIT_MS} ms)"
    if kind != "clap":
        return "PASS", median, f"RESULT: PASS ({kind}, not clap)"
    return "PASS", median, f"RESULT: PASS (median {shown} ms < {LIMIT_MS} ms)"


def _say(text):
    print(text, flush=True)


def _wait_for_trigger(listener, presses, deadline):
    """The next trigger event, or None once the deadline has passed."""
    if listener.kind == "hotkey":
        while not presses.empty():
            presses.get_nowait()  # pressed while we were still speaking
        try:
            return presses.get(timeout=max(0.0, deadline - time.monotonic()))
        except queue.Empty:
            return None
    if listener.kind == "stdin":
        return None
    listener.source.flush()
    listener.source.interrupt = lambda: time.monotonic() >= deadline
    return next(iter(listener.trigger), None)


def _first_sentence_chunk(tts, text):
    """The first piece of speech, cut to about one sentence if it is the whole text."""
    chunk, rate = next(iter(tts.stream(text)))
    if tts.name == "sapi":  # synthesized in one piece; cut by share of characters
        share = min(1.0, 1.2 * len(split_sentences(text)[0]) / len(text))
        chunk = chunk[:int(len(chunk) * share)]
    return chunk, rate


def run_round(tts, playback, text, event, event_at):
    """Chime, speak the first sentence and return this round's timings in ms."""
    playback.first_audio_at = None
    playback.put(chime_samples(), CHIME_RATE)
    chunk, rate = _first_sentence_chunk(tts, text)
    playback.finish()  # the chime; what is measured next is speech
    chime_at, playback.first_audio_at = playback.first_audio_at, None
    playback.put(chunk, rate)
    playback.finish()
    trigger_ms = (event_at - event.get("onset_stamp", event_at)) * 1000
    first_audio_ms = (playback.first_audio_at - event_at) * 1000
    return {
        "trigger_ms": round(trigger_ms, 1),
        "chime_ms": round((chime_at - event_at) * 1000, 1),
        "first_audio_ms": round(first_audio_ms, 1),
        "clap_to_audio_ms": round(trigger_ms + first_audio_ms, 1),
    }


def _prompt(listener, number):
    if listener.kind == "clap":
        action = "Double-clap now (about 30 cm from the laptop microphone)."
    elif listener.kind == "hotkey":
        action = "Press Control Alt J now."
    else:
        action = f"Say the {listener.kind} phrase now."
    lead = "READY. " if number == 1 else ""
    _say(f"{lead}{action} Round {number} of {ROUNDS}.")


def measure(listener, tts, playback, text, rounds):
    """Fill rounds until there are five or 60 seconds have passed."""
    presses = queue.Queue()
    if listener.kind == "hotkey":
        pump(listener.trigger, presses.put)
    if listener.kind == "stdin":
        _say("No trigger works on this machine, so nothing can be measured.")
        return
    deadline = time.monotonic() + WINDOW_SECONDS
    while len(rounds) < ROUNDS and time.monotonic() < deadline:
        playback.wait_quiet(QUIET_MS)
        _prompt(listener, len(rounds) + 1)
        event = _wait_for_trigger(listener, presses, deadline)
        if event is None:
            return
        rounds.append(run_round(tts, playback, text, event, time.perf_counter()))


def _degraded(where, reason, fallback):
    _say(f"DEGRADED {where}: {reason}. Falling back to {fallback}.")


def report(rounds, listener, engine, output, path=RESULT):
    """Print the rounds, write the JSON and print the one RESULT line."""
    for number, item in enumerate(rounds, start=1):
        _say(f"round {number}: trigger {item['trigger_ms']} ms + first audio "
             f"{item['first_audio_ms']} ms = {item['clap_to_audio_ms']} ms")
    status, median, line = evaluate([item["clap_to_audio_ms"] for item in rounds], listener.kind)
    if median is not None:
        _say(f"median: {round(median, 1)} ms")
    calibration = listener.calibration or {}
    path.write_text(json.dumps({
        "status": status, "rounds": rounds, "median_ms": median, "limit_ms": LIMIT_MS,
        "trigger": listener.kind, "engine": engine,
        "input": listener.input, "output": output,
        "ambient": calibration.get("ambient"), "threshold": calibration.get("threshold"),
        "utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }, indent=2) + "\n", encoding="utf-8")
    _say(line)
    return 0 if status == "PASS" else 1


def main():
    rounds = []
    listener = playback = None
    try:
        text = BRIEFING.read_text(encoding="utf-8-sig")
        tts = make_tts()
        if tts.name != "piper":
            _say(f"DEGRADED tts: Piper is not in use; speaking with {tts.name}.")
        device, output = output_device(lambda error: _say(f"No output: {short_reason(error)}"))
        playback = Playback(device=device)
        _say("Stay quiet for 2 seconds while I listen to the room.")
        listener = build_listener("clap", _degraded)
        if listener.kind == "hotkey":
            _say("HOTKEY MODE: timing starts at the keypress. This does not test the clap.")
        try:
            measure(listener, tts, playback, text, rounds)
        except KeyboardInterrupt:
            _say("Interrupted.")
        except Exception as error:  # still record the rounds we have
            _say(f"Stopped: {short_reason(error)}")
        return report(rounds, listener, tts.name, output)
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        print(f"voice: {short_reason(error)}", file=sys.stderr)
        return 1
    finally:
        if listener is not None:
            listener.close()
        if playback is not None:
            playback.close()


if __name__ == "__main__":
    sys.exit(main())
