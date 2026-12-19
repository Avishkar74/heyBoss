"""The live acceptance measurement: python -m voice.live_test

Five double claps; for each, the time from the second clap to the first speech
audio. Writes voice/live_test_result.json. No audio content is printed or stored.

python -m voice.live_test --diagnose only measures what the microphone hears for
30 seconds and writes voice/live_diagnostic_result.json (numbers, no audio).
It also lists every transient, at the clap threshold and at a lower probe level.

Both modes are explicit experiments with the parked clap trigger and enable it themselves.
"""

import argparse
import datetime
import json
import pathlib
import queue
import statistics
import sys
import time

import numpy as np

from voice.audio import CHIME_RATE, Playback, chime_samples
from voice.frames import FRAME_MS
from voice.main import QUIET_MS, build_listener, open_mic, output_device, pump, short_reason
from voice.trigger import DECAY_SECONDS, ClapTrigger, _rms
from voice.tts import make_tts, split_sentences

# The verdict cut-offs of --diagnose. They only label a measurement; the detector does not use them.
NO_SIGNAL_PEAK = 0.005          # max_peak under this: nothing is being captured
HEARD_PEAK = 0.005              # max_peak at least this, and ...
HEARD_AMBIENT_MULTIPLE = 3.0    # ... max_rms over this many times ambient: a clap was heard
ABOVE_THRESHOLD_RATIO = 1.0     # max_rms at least this many times threshold: it was crossed

DIAGNOSE_SECONDS = 30.0
LINE_SECONDS = 0.2
MAX_SAMPLES = 150
DIAGNOSTIC_RESULT = pathlib.Path(__file__).with_name("live_diagnostic_result.json")

# diagnostic only, below every clap and snap measured on the first laptop (about 50x ambient);
# the detector does not use it
PROBE_MULTIPLE_OF_AMBIENT = 20.0
# Quiet frames that end a run: the detector's own release time, in frames.
RELEASE_FRAMES = round(DECAY_SECONDS / (FRAME_MS / 1000))
MERGED_CANDIDATE_SECONDS = 0.25  # a longer probe run could be two transients joined
MAX_RUNS = 100  # per list in the result file

ROUNDS = 5
LIMIT_MS = 1500
WINDOW_SECONDS = 60.0
BRIEFING = pathlib.Path(__file__).with_name("tests") / "briefing.txt"
RESULT = pathlib.Path(__file__).with_name("live_test_result.json")
EXPERIMENTAL_LINE = "EXPERIMENTAL: the clap trigger is parked and off by default"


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


def verdict_for(ambient, threshold, max_rms, max_peak, crossings, longest_seconds):
    """(verdict, the line to print), from the measured numbers only."""
    if max_peak < NO_SIGNAL_PEAK:
        verdict = "NO SIGNAL"
        detail = (f"max_peak={max_peak:.4f} < {NO_SIGNAL_PEAK}. Check the Windows input level "
                  "and the selected input device.")
    elif (max_rms < ABOVE_THRESHOLD_RATIO * threshold and max_peak >= HEARD_PEAK
          and max_rms > HEARD_AMBIENT_MULTIPLE * ambient):
        verdict = "BELOW THRESHOLD"
        detail = (f"the microphone hears it but the threshold is too high: "
                  f"max_rms/threshold = {max_rms / threshold:.2f}")
    elif max_rms >= ABOVE_THRESHOLD_RATIO * threshold:
        verdict = "ABOVE THRESHOLD"
        detail = (f"the level crossed it, so any failure is in the double-clap shape: "
                  f"{crossings} separate crossings, longest {longest_seconds:.2f} s over")
    else:
        verdict = "INCONCLUSIVE"
        detail = (f"nothing louder than {HEARD_AMBIENT_MULTIPLE:g} x ambient was heard, "
                  "clap louder or closer")
    return verdict, f"VERDICT: {verdict}: {detail}"


def find_runs(levels, floor, release_frames=RELEASE_FRAMES):
    """The runs above floor in [(rms, peak sample)] per frame.

    A run ends once release_frames frames in a row are not above floor. Its end
    is the end of its last loud frame, and a gap is measured from that end.
    """
    spans = []  # [first loud frame, last loud frame]
    for index, (level, _peak) in enumerate(levels):
        if level <= floor:
            continue
        if spans and index - spans[-1][1] <= release_frames:
            spans[-1][1] = index
        else:
            spans.append([index, index])
    frame_seconds = FRAME_MS / 1000
    runs = []
    previous_end = None
    for number, (first, last) in enumerate(spans, start=1):
        end = last + 1
        rms, peaks = zip(*levels[first:end])
        gap = None if previous_end is None else round((first - previous_end) * frame_seconds, 2)
        runs.append({
            "index": number,
            "start_s": round(first * frame_seconds, 2),
            "end_s": round(end * frame_seconds, 2),
            "duration_s": round((end - first) * frame_seconds, 2),
            "peak_rms": round(max(rms), 6),
            "peak_sample": round(max(peaks), 6),
            "gap_s": gap,
        })
        previous_end = end
    return runs


def _print_runs(probe_runs, threshold_runs):
    for run in probe_runs:
        gap = "none" if run["gap_s"] is None else f"{run['gap_s']:.2f}s"
        _say(f"run {run['index']}  start={run['start_s']:.2f}s end={run['end_s']:.2f}s "
             f"dur={run['duration_s']:.2f}s peak_rms={run['peak_rms']:.4f} "
             f"peak={run['peak_sample']:.4f} gap={gap}")
    gaps = ",".join(f"{run['gap_s']:.2f}s" for run in probe_runs[1:]) or "none"
    _say(f"runs: threshold={len(threshold_runs)} probe={len(probe_runs)} probe_gaps={gaps}")
    merged = [run for run in probe_runs if run["duration_s"] > MERGED_CANDIDATE_SECONDS]
    for run in merged:
        _say(f"merged_candidate=yes run={run['index']} dur={run['duration_s']:.2f}s")
    if not merged:
        _say("merged_candidate=no")


def diagnose(frames, input_name, path=DIAGNOSTIC_RESULT, seconds=DIAGNOSE_SECONDS, *,
             transients=False):
    """Calibrate like the clap trigger, print levels, write the JSON and the verdict.

    Each printed line (and JSON sample) is the loudest frame by RMS since the
    previous one, so a 20 ms clap between two lines is not missed.

    transients adds the runs at the probe level and at the threshold, per frame:
    printed after the verdict (which is then repeated, to stay the last line)
    and written to the JSON.
    """
    frames = iter(frames)
    calibration = ClapTrigger(frames).calibration()
    ambient, threshold = calibration["ambient"], calibration["threshold"]
    probe = ambient * PROBE_MULTIPLE_OF_AMBIENT
    if transients:
        _say(f"calibration ambient={ambient:.6f} threshold={threshold:.4f} probe={probe:.4f}")
    levels = []  # (rms, peak sample) of every frame
    frame_seconds = FRAME_MS / 1000
    per_line = round(LINE_SECONDS / frame_seconds)
    total = round(seconds / frame_seconds)
    max_rms = max_peak = 0.0
    crossings = run = longest = 0
    samples = []
    loudest = None  # (level, peak) of the current line

    def emit(count):
        level, peak = loudest
        t = round(count * frame_seconds, 1)
        crest = peak / level if level else 0.0
        over = "yes" if level > threshold else "no"
        _say(f"t={t:.1f}s level={level:.4f} peak={peak:.4f} ambient={ambient:.6f} "
             f"threshold={threshold:.4f} crest={crest:.1f} over={over} "
             f"max_rms={max_rms:.4f} max_peak={max_peak:.4f}")
        if len(samples) < MAX_SAMPLES:
            samples.append({"t": t, "level": round(level, 6), "peak": round(peak, 6)})

    count = 0
    for frame in frames:
        count += 1
        level = _rms(frame)
        peak = float(np.max(np.abs(frame)))
        max_rms, max_peak = max(max_rms, level), max(max_peak, peak)
        levels.append((level, peak))
        if level > threshold:
            crossings += run == 0
            run += 1
            longest = max(longest, run)
        else:
            run = 0
        if loudest is None or level > loudest[0]:
            loudest = level, peak
        if count % per_line == 0:
            emit(count)
            loudest = None
        if count >= total:
            break
    if loudest is not None:
        emit(count)

    verdict, line = verdict_for(ambient, threshold, max_rms, max_peak, crossings,
                                longest * frame_seconds)
    result = {
        "utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "input": input_name, "ambient": ambient, "threshold": threshold,
        "max_rms": max_rms, "max_peak": max_peak, "crossings": crossings,
        "verdict": verdict, "samples": samples,
    }
    if transients:
        probe_runs = find_runs(levels, probe)
        threshold_runs = find_runs(levels, threshold)
        result.update({
            "probe": probe, "release_frames": RELEASE_FRAMES,
            "probe_runs": probe_runs[:MAX_RUNS], "threshold_runs": threshold_runs[:MAX_RUNS],
        })
    path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    _say(line)
    if transients:
        _print_runs(probe_runs, threshold_runs)
        _say(line)
    return 0


def run_diagnose():
    """--diagnose on the microphone the clap trigger uses; no speech and no chime."""
    source = None
    try:
        _say("DIAGNOSE: clap twice, clearly, about 30 cm from the laptop, a few times, "
             "over the next 30 seconds")
        _say("Stay quiet for 2 seconds")
        name, source = open_mic()
        _say(f"input: {name}")
        return diagnose(source, name, transients=True)
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        print(f"voice: {short_reason(error)}", file=sys.stderr)
        return 1
    finally:
        if source is not None:
            source.close()


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m voice.live_test")
    parser.add_argument("--diagnose", action="store_true",
                        help="only measure microphone levels for 30 seconds")
    args = parser.parse_args(argv)
    _say(EXPERIMENTAL_LINE)
    if args.diagnose:
        return run_diagnose()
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
        listener = build_listener("clap", _degraded, experimental=True)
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
