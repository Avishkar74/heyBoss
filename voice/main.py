"""The voice sidecar: python -u -m voice.main [--wav F] [--trigger T] [--no-listen] [--null-sink]

The default trigger is ctrl+alt+j. --trigger clap or wakeword is experimental and also needs
--experimental-audio-trigger (or VOICE_EXPERIMENTAL_AUDIO_TRIGGER=1).

Speaks JSON lines over stdio as described in voice/protocol.md. One thread runs
the state machine; helpers only feed it (stdin commands, mic frames, hotkey
presses). Audio content and transcripts are never logged.
"""

import argparse
import collections
import itertools
import json
import os
import pathlib
import queue
import sys
import threading
import time

import numpy as np

from voice import stt
from voice.audio import CHIME_RATE, Playback, chime_samples, pick_input, pick_output
from voice.frames import MicUnavailable, mic_frames, wav_frames
from voice.trigger import (AUDIO_TRIGGERS, DEFAULT_TRIGGER, REFUSED_REASON, TRIGGERS,
                           ClapTrigger, HotkeyTrigger, TriggerUnavailable, audio_opt_in,
                           make_trigger)
from voice.tts import make_tts

ANSWER_TIMEOUT_SECONDS = 10.0
QUIET_MS = 300
SILENT_MIC_FRAMES = 100     # 2 s of exact zeros is not a working microphone
MAX_QUEUED_FRAMES = 1500    # 30 s

MIC_LINE = "I cannot hear the microphone, so press Control Alt J to wake me."
DEAF_LINE = "I cannot listen, so I will only speak what I am sent."
STT_LINE = "I can read the briefing but I cannot hear questions."
UNKNOWN_LINE = "I don't have that."
SELF_TEST_LINE = "Nightshift voice self test."

TESTS_DIR = pathlib.Path(__file__).with_name("tests")

_END = object()


def short_reason(error):
    return " ".join(str(error).split())[:200]


class _Stamped(np.ndarray):
    """A frame carrying the time.perf_counter() value taken when it was read."""

    stamp = None


def _stamp(frame):
    stamped = np.asarray(frame).view(_Stamped)
    stamped.stamp = time.perf_counter()
    return stamped


class FrameSource:
    """One shared, resumable stream of stamped frames.

    A live source is read on its own thread, so that flush() can throw away what
    was recorded while we were speaking. A file is read on demand. Setting
    interrupt to a callable ends the current iteration when it returns True; a
    later iteration carries on.
    """

    def __init__(self, frames, live=False):
        self.live = live
        self.exhausted = False
        self.interrupt = None
        self._frames = iter(frames)
        self._closing = threading.Event()
        self._queue = queue.Queue()
        self._reader = None
        if live:
            self._prime()
            self._reader = threading.Thread(target=self._read, name="voice-mic", daemon=True)
            self._reader.start()

    def _prime(self):
        """Fail now, on this thread, if the microphone cannot deliver sound."""
        for _ in range(SILENT_MIC_FRAMES):
            frame = next(self._frames, None)
            if frame is None:
                raise MicUnavailable("the microphone delivered no audio")
            self._queue.put(_stamp(frame))
            if np.any(frame):
                return
        self._close_frames()
        raise MicUnavailable(
            "the microphone delivers only digital silence; it may be muted or blocked "
            "by Windows privacy settings")

    def _read(self):
        try:
            for frame in self._frames:
                if self._closing.is_set():
                    break
                self._queue.put(_stamp(frame))
                while self._queue.qsize() > MAX_QUEUED_FRAMES:
                    self._queue.get_nowait()
            self._queue.put(_END)
        except Exception as error:  # the device went away
            self._queue.put(MicUnavailable(f"the microphone stopped: {short_reason(error)}"))
        finally:
            self._close_frames()

    def _close_frames(self):
        close = getattr(self._frames, "close", None)
        if close is not None:
            close()

    def _interrupted(self):
        return self._closing.is_set() or (self.interrupt is not None and self.interrupt())

    def __iter__(self):
        return self

    def __next__(self):
        while not self._interrupted() and not self.exhausted:
            if not self.live:
                frame = next(self._frames, _END)
                item = frame if frame is _END else _stamp(frame)
            else:
                try:
                    item = self._queue.get(timeout=0.05)
                except queue.Empty:
                    continue
            if item is _END:
                self.exhausted = True
            elif isinstance(item, Exception):
                raise item
            else:
                return item
        raise StopIteration

    def flush(self):
        """Drop frames already recorded; a file has none to drop."""
        while self.live:
            try:
                item = self._queue.get_nowait()
            except queue.Empty:
                return
            if item is _END or isinstance(item, Exception):
                self._queue.put(item)
                return

    def close(self):
        self._closing.set()
        if self._reader is None:
            self._close_frames()
        else:
            self._reader.join(2)


def open_mic():
    """(device name, live FrameSource); raises MicUnavailable."""
    try:
        device, name = pick_input()
    except Exception as error:  # no PortAudio, or no input device
        raise MicUnavailable(f"no microphone: {short_reason(error)}") from error
    return name, FrameSource(mic_frames(device), live=True)


def open_wav(path):
    frames = list(wav_frames(path))  # a bad file fails here, not mid-exchange
    return f"wav:{pathlib.Path(path).name}", FrameSource(frames)


class Listener:
    """What is listening: the input, its frames and the trigger in use."""

    def __init__(self):
        self.input = "none"
        self.source = None
        self.trigger = None
        self.kind = "stdin"
        self.calibration = None
        self.mic_failed = False

    def close(self):
        if self.trigger is not None:
            self.trigger.close()
        if self.source is not None:
            self.source.close()
        self.trigger = self.source = None


def _attach_hotkey(listener, hotkey, degraded):
    """ctrl+alt+j, else commands only; never an audio trigger."""
    try:
        listener.trigger, listener.kind = hotkey(), "hotkey"
    except TriggerUnavailable as error:
        listener.kind = "stdin"
        degraded("trigger", short_reason(error), "stdin")


def _attach_mic(listener, wanted, opener, hotkey, trigger_factory, degraded):
    listener.input, listener.source = opener()  # questions need it, whatever the trigger
    if wanted == "hotkey":
        _attach_hotkey(listener, hotkey, degraded)
        return
    listener.trigger = trigger_factory(wanted, listener.source)
    listener.kind = listener.trigger.name
    if listener.kind != wanted:
        degraded("trigger", f"{wanted} is unavailable", listener.kind)
    calibrate = getattr(listener.trigger, "calibration", None)
    if calibrate is not None:
        listener.calibration = calibrate()


def _report_degraded(where, reason, fallback):
    print(f"voice: degraded {where} ({reason}); falling back to {fallback}",
          file=sys.stderr, flush=True)


def _opted_in_trigger(name, frames):
    return make_trigger(name, frames, experimental=True)


def build_listener(wanted=None, degraded=_report_degraded, opener=open_mic, hotkey=HotkeyTrigger,
                   trigger_factory=_opted_in_trigger, experimental=False):
    """ctrl+alt+j, else commands only; an audio trigger only when opted into.

    wanted is VOICE_TRIGGER if not given, else the hotkey. trigger_factory is called only for
    clap and wakeword, and only when experimental is True or the opt-in variable is set.
    degraded(where, reason, fallback) is called for every step down.
    """
    wanted = (wanted or os.environ.get("VOICE_TRIGGER") or DEFAULT_TRIGGER).strip().lower()
    if wanted in AUDIO_TRIGGERS and not audio_opt_in(experimental):
        degraded("trigger", REFUSED_REASON, DEFAULT_TRIGGER)
        wanted = DEFAULT_TRIGGER
    elif wanted not in TRIGGERS:
        degraded("trigger", f"{wanted} is unavailable", DEFAULT_TRIGGER)
        wanted = DEFAULT_TRIGGER
    listener = Listener()
    try:
        _attach_mic(listener, wanted, opener, hotkey, trigger_factory, degraded)
        return listener
    except MicUnavailable as error:
        listener.close()
        listener.input, listener.calibration, listener.mic_failed = "none", None, True
        degraded("mic", short_reason(error), "hotkey")
    _attach_hotkey(listener, hotkey, degraded)
    return listener


def pump(trigger, deliver):
    """Hand a blocking trigger's events to deliver() from a daemon thread."""
    def run():
        for event in trigger:
            deliver(event)

    threading.Thread(target=run, name="voice-trigger", daemon=True).start()


class Sidecar:
    """IDLE -> BRIEFING -> FOLLOWUP -> ANSWER, then IDLE again."""

    def __init__(self, emit, tts, playback, wanted=DEFAULT_TRIGGER, listen=True, output="none",
                 opener=open_mic, hotkey=HotkeyTrigger, trigger_factory=_opted_in_trigger,
                 transcriber_factory=stt.Transcriber, capture=stt.capture_question,
                 answer_timeout=ANSWER_TIMEOUT_SECONDS, experimental=False):
        self._emit = emit
        self._tts = tts
        self._playback = playback
        self._wanted = wanted
        self._listen_wanted = listen
        self._output = output
        self._factories = {"opener": opener, "hotkey": hotkey, "trigger_factory": trigger_factory,
                           "experimental": experimental}
        self._transcriber_factory = transcriber_factory
        self._transcriber = None
        self._capture = capture
        self._answer_timeout = answer_timeout
        self._listener = Listener()
        self._inbox = queue.Queue()
        self._backlog = collections.deque()
        self._numbers = itertools.count(1)
        self._stop_seq = 0
        self._shutdown = threading.Event()
        self._said_once = set()
        self._armed = True

    # Called from other threads.

    def submit(self, command):
        number = next(self._numbers)
        if command.get("cmd") == "stop":
            self._stop_seq = number
            self._playback.stop()
        self._inbox.put(("cmd", number, command))

    def close_input(self):
        self._shutdown.set()
        self._playback.stop()
        self._inbox.put(("eof",))

    def error(self, where, message):
        self._emit({"ev": "error", "where": where, "message": short_reason(message)})

    # Start-up and degradation.

    def _degraded(self, where, reason, fallback):
        self._emit({"ev": "degraded", "where": where, "reason": reason, "fallback": fallback})
        _report_degraded(where, reason, fallback)

    def _ready(self):
        calibration = self._listener.calibration or {}
        self._emit({
            "ev": "ready", "input": self._listener.input, "output": self._output,
            "tts": self._tts.name, "trigger": self._listener.kind,
            "ambient": calibration.get("ambient"), "threshold": calibration.get("threshold"),
        })

    def _say_once(self, line):
        if line not in self._said_once:
            self._said_once.add(line)
            self._say(line)

    def _attach(self, **overrides):
        factories = {**self._factories, **overrides}
        self._listener = build_listener(self._wanted, self._degraded, **factories)
        if self._listener.kind == "hotkey":
            pump(self._listener.trigger,
                 lambda event: self._inbox.put(("trigger", event)))

    def _announce_listener(self):
        if self._listener.mic_failed:
            self._say_once(MIC_LINE if self._listener.kind == "hotkey" else DEAF_LINE)

    def start(self):
        if self._tts.name != "piper":
            self._degraded("tts", "piper is not in use", self._tts.name)
        stt_missing = False
        if self._listen_wanted:
            self._attach()
            try:
                self._transcriber = self._transcriber_factory()
            except stt.SttUnavailable as error:
                stt_missing = True
                self._degraded("stt", short_reason(error), "briefing only")
        self._ready()
        self._announce_listener()
        if stt_missing:
            self._say_once(STT_LINE)

    def _lose_mic(self, error):
        self._listener.close()

        def gone():
            raise error

        self._attach(opener=gone)
        self._ready()
        self._announce_listener()

    # Speaking.

    def _stopped(self, number):
        return self._shutdown.is_set() or self._stop_seq > number

    def _say(self, text, number=float("inf")):
        generation = self._playback.generation
        if self._stopped(number) or not text.strip():
            return
        try:
            for chunk, rate in self._tts.stream(text):
                if self._playback.generation != generation:
                    break
                self._playback.put(chunk, rate, generation)
            self._playback.finish()
        except Exception as error:  # synthesis or the output device
            self.error("tts", error)

    def _chime(self):
        try:
            self._playback.put(chime_samples(), CHIME_RATE)
            self._playback.finish()
        except Exception as error:
            self.error("audio", error)

    # Listening.

    def _can_arm(self):
        source = self._listener.source
        return (self._armed and source is not None and not source.exhausted
                and self._listener.kind in ("clap", "wakeword"))

    def _on_trigger(self, event):
        message = {"ev": "trigger", "kind": event["kind"]}
        if "score" in event:
            message["score"] = event["score"]
        self._emit(message)
        source = self._listener.source
        if source is not None and not source.live:
            self._armed = False  # the rest of the file is the question
        self._chime()

    def _listen(self):
        """IDLE: run the trigger until it fires or something else arrives."""
        source = self._listener.source
        self._playback.wait_quiet(QUIET_MS)
        source.flush()

        def busy():
            return self._shutdown.is_set() or not self._inbox.empty()

        source.interrupt = busy
        try:
            for event in self._listener.trigger:
                self._on_trigger(event)
                return
        except MicUnavailable as error:
            self._lose_mic(error)
            return
        if not busy():
            self._armed = False  # the trigger has nothing more to read

    def _question(self, number):
        """FOLLOWUP: one question as text, or "" if there is none."""
        source = self._listener.source
        self._playback.wait_quiet(QUIET_MS)
        if self._stopped(number):
            return ""
        source.flush()
        source.interrupt = lambda: self._stopped(number)
        try:
            samples = self._capture(source)
            if self._stopped(number) or not len(samples):
                return ""
            return self._transcriber.transcribe(samples)
        except MicUnavailable as error:
            self._lose_mic(error)
        except Exception as error:
            self.error("stt", error)
        return ""

    # States.

    def _next_in_answer(self, deadline):
        try:
            return self._inbox.get(timeout=max(0.0, min(0.05, deadline - time.monotonic())))
        except queue.Empty:
            return None

    def _await_answer(self, number, run_id):
        """ANSWER: speak Node's answer, or say we have none after the timeout."""
        deadline = time.monotonic() + self._answer_timeout
        while not self._stopped(number):
            item = self._next_in_answer(deadline)
            if item is None:
                if time.monotonic() >= deadline:
                    self._say(UNKNOWN_LINE, number)
                    return
                continue
            if item[0] != "cmd":
                continue  # a trigger mid-exchange is dropped; eof sets shutdown
            _, sequence, command = item
            name = command.get("cmd")
            if name == "answer" and command.get("id") == run_id:
                self._say(str(command.get("text", "")), sequence)
                return
            if name == "speak":
                self._say(str(command.get("text", "")), sequence)
            elif name != "stop":
                self._backlog.append((sequence, command))

    def _briefing(self, number, command):
        run_id = command.get("id")
        if not self._stopped(number):
            self._emit({"ev": "speaking", "id": run_id})
            self._say(str(command.get("text", "")), number)
        can_hear = self._listener.source is not None and self._transcriber is not None
        if command.get("listen") and can_hear and not self._stopped(number):
            question = self._question(number)
            if question:
                self._emit({"ev": "question", "id": run_id, "text": question})
                self._await_answer(number, run_id)
        if not self._shutdown.is_set():
            self._emit({"ev": "done", "id": run_id})
        self._armed = True

    def _handle(self, number, command):
        name = command.get("cmd")
        if name == "briefing":
            self._briefing(number, command)
        elif name == "speak":
            self._say(str(command.get("text", "")), number)
        elif name == "answer":
            self.error("protocol", "no question is waiting for this answer")
        elif name != "stop":  # stop already took effect in submit()
            self.error("protocol", "unknown command")

    def _step(self):
        if self._backlog:
            self._handle(*self._backlog.popleft())
            return
        if self._inbox.empty() and self._can_arm():
            self._listen()
            return
        try:
            item = self._inbox.get(timeout=0.1)  # a timeout lets ctrl+c through
        except queue.Empty:
            return
        if item[0] == "cmd":
            self._handle(item[1], item[2])
        elif item[0] == "trigger":
            self._on_trigger(item[1])

    def run(self):
        self.start()
        while not self._shutdown.is_set():
            self._step()
        return 0

    def close(self):
        self._shutdown.set()
        self._playback.stop()
        self._listener.close()
        self._playback.close()


def read_commands(stream, sidecar):
    """Feed JSON lines from a binary stream to the sidecar until it closes."""
    try:
        for line in iter(stream.readline, b""):
            if not line.strip():
                continue
            try:
                command = json.loads(line.decode("utf-8-sig"))
            except ValueError:
                command = None
            if isinstance(command, dict):
                sidecar.submit(command)
            else:
                sidecar.error("protocol", "expected one JSON object per line")
    finally:
        sidecar.close_input()


def make_writer(stream):
    lock = threading.Lock()

    def emit(event):
        with lock:
            stream.write(json.dumps(event) + "\n")
            stream.flush()

    return emit


class _NullStream:
    """An output stream that discards what it is given."""

    def __init__(self):
        self.samples = 0

    def start(self):
        pass

    def write(self, data):
        self.samples += len(data)

    def stop(self):
        pass

    abort = close = stop


def _check(function):
    try:
        return "pass" if function() else "fail"
    except Exception as error:  # the reason goes to stderr, the verdict to the JSON
        print(f"voice: self-test: {short_reason(error)}", file=sys.stderr, flush=True)
        return "fail"


def self_test(out):
    """Check TTS, STT and the trigger without any audio hardware."""
    engine = make_tts("piper")
    sink = _NullStream()

    def speaks():
        with Playback(stream_factory=lambda _rate, _device: sink) as playback:
            engine.speak(SELF_TEST_LINE, playback)
            playback.finish()
        return engine.name == "piper" and sink.samples > 0

    checks = {"tts": _check(speaks)}
    loaded = []
    checks["stt"] = _check(lambda: loaded.append(stt.Transcriber()) or True)
    checks["trigger"] = _check(
        lambda: len(list(ClapTrigger(wav_frames(TESTS_DIR / "double_clap.wav")))) == 1)
    for name in ("hello.wav", "question.wav"):
        path = TESTS_DIR / name  # a missing fixture fails in read_wav, never skips
        checks[name] = _check(
            lambda: bool(loaded and loaded[0].transcribe(stt.read_wav(path))))
    result = "fail" if "fail" in checks.values() else "pass"
    out.write(json.dumps({"self_test": result, "checks": checks, "engine": engine.name}) + "\n")
    out.flush()
    return 0 if result == "pass" else 1


def output_device(report):
    """(index, name), or (None, "none") after calling report(error)."""
    try:
        return pick_output()
    except Exception as error:
        report(error)
        return None, "none"


def open_output(args, emit):
    """(playback, output name). With --null-sink no output device is looked for or opened."""
    if args.null_sink:
        return Playback(stream_factory=lambda _rate, _device: _NullStream()), "null"
    device, output = output_device(
        lambda error: emit({"ev": "error", "where": "audio", "message": short_reason(error)}))
    return Playback(device=device), output


def parse_args(argv):
    parser = argparse.ArgumentParser(prog="python -m voice.main", description=__doc__)
    parser.add_argument("--wav", type=pathlib.Path, help="read input from a WAV, not the mic")
    parser.add_argument("--trigger", choices=TRIGGERS, help="overrides VOICE_TRIGGER")
    parser.add_argument("--experimental-audio-trigger", action="store_true",
                        help="allow the parked clap and wakeword triggers")
    parser.add_argument("--no-listen", action="store_true", help="only speak what is sent")
    parser.add_argument("--null-sink", action="store_true",
                        help="discard the audio instead of playing it")
    parser.add_argument("--self-test", action="store_true")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    out = sys.stdout
    sys.stdout = sys.stderr  # a library print must not corrupt the protocol
    try:
        if args.self_test:
            return self_test(out)
        return _serve(args, make_writer(out))
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        print(f"voice: {short_reason(error)}", file=sys.stderr, flush=True)
        return 1
    finally:
        sys.stdout = out


def _serve(args, emit):
    wanted = (args.trigger or os.environ.get("VOICE_TRIGGER") or DEFAULT_TRIGGER).strip().lower()
    playback, output = open_output(args, emit)
    options = {}
    if args.wav is not None:
        wav = open_wav(args.wav)
        options["opener"] = lambda: wav
    sidecar = Sidecar(emit, make_tts(), playback, wanted=wanted,
                      listen=not args.no_listen, output=output,
                      experimental=audio_opt_in(args.experimental_audio_trigger), **options)
    # Unbuffered, so that exiting while the reader is blocked holds no stdin lock.
    stdin = open(sys.stdin.fileno(), "rb", buffering=0, closefd=False)
    threading.Thread(target=read_commands, args=(stdin, sidecar),
                     name="voice-stdin", daemon=True).start()
    try:
        return sidecar.run()
    finally:
        sidecar.close()


if __name__ == "__main__":
    sys.exit(main())
