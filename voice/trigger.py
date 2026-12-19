"""What wakes the assistant: ctrl+alt+j. A double clap or a wake word is experimental.

The audio triggers are parked: they stay here but are off unless explicitly opted into.
Every trigger is an iterable of event dicts with a "kind", a .name and a close().
The clap thresholds are tuned on synthetic audio only, not on a real room.
"""

import ctypes
import os
import queue
import sys
import threading
import time

import numpy as np

from voice.frames import FRAME_MS, FRAME_SAMPLES, SAMPLE_RATE

CALIBRATION_SECONDS = 2.0
K = 6.0                 # threshold as a multiple of the ambient RMS (about +15.6 dB)
ABS_MIN = 0.02          # full scale is 1.0; about -34 dBFS
AMBIENT_FLOOR = 1e-4    # keeps digital silence from calibrating to zero
MIN_CREST = 4.0         # peak/RMS: a sine is 1.4, steady noise about 3
DECAY_SECONDS = 0.15    # a clap is back under the threshold within this
MIN_GAP_SECONDS = 0.15
MAX_GAP_SECONDS = 0.70
REFRACTORY_SECONDS = 1.5
# A deliberate double tap stands alone; typing is a stream. Transients no further apart than
# this belong to one run, and a run is judged only after this much time without another one.
# It is longer than the pauses inside a typed sentence (about 0.5 s).
QUIET_SECONDS = MAX_GAP_SECONDS
# The most transients in a run that can still wake: two claps, or an excited third.
# A longer run is a typing stream (or applause), even if two of its members look like a pair.
MAX_RUN_TRANSIENTS = 3

WAKEWORD_MODEL = "hey_jarvis"
WAKEWORD_THRESHOLD = 0.5
WAKEWORD_SAMPLES = 1280  # 80 ms, the chunk openWakeWord expects

TRIGGERS = ("clap", "hotkey", "wakeword")
DEFAULT_TRIGGER = "hotkey"
AUDIO_TRIGGERS = ("clap", "wakeword")  # experimental, opt-in only
OPT_IN_VARIABLE = "VOICE_EXPERIMENTAL_AUDIO_TRIGGER"
REFUSED_REASON = ("clap is experimental and disabled by default; "
                  "pass --experimental-audio-trigger to try it")

_FRAME_SECONDS = FRAME_MS / 1000
_EPSILON = 1e-9


class TriggerUnavailable(RuntimeError):
    """This trigger cannot be used on this machine."""


def _close(source):
    close = getattr(source, "close", None)
    if close is not None:
        close()


def _rms(frame):
    return float(np.sqrt(np.mean(np.square(frame, dtype=np.float64))))


class ClapTrigger:
    """Yields {"kind": "clap", "score", "t"} for two short, sharp onsets.

    t is the start of the second clap, in seconds into the stream (calibration
    included). The event is yielded once quiet_seconds have passed without another
    transient (or the stream ends), and only if the run holds at most
    max_run_transients of them. If the frames carry a .stamp, the event also has
    the second clap's "onset_stamp".
    """

    name = "clap"

    def __init__(self, frames, calibration_seconds=CALIBRATION_SECONDS, k=K, abs_min=ABS_MIN,
                 ambient_floor=AMBIENT_FLOOR, min_crest=MIN_CREST, decay_seconds=DECAY_SECONDS,
                 min_gap_seconds=MIN_GAP_SECONDS, max_gap_seconds=MAX_GAP_SECONDS,
                 refractory_seconds=REFRACTORY_SECONDS, quiet_seconds=QUIET_SECONDS,
                 max_run_transients=MAX_RUN_TRANSIENTS):
        self._frames = iter(frames)
        self._quiet = quiet_seconds
        self._max_run = max_run_transients
        self._calibration_frames = max(1, round(calibration_seconds / _FRAME_SECONDS))
        self._k = k
        self._abs_min = abs_min
        self._ambient_floor = ambient_floor
        self._min_crest = min_crest
        self._decay = decay_seconds
        self._min_gap = min_gap_seconds
        self._max_gap = max_gap_seconds
        self._refractory = refractory_seconds
        self._calibration = None
        self._index = 0  # frames consumed

    def calibration(self):
        """{"ambient", "threshold"}; reads the calibration frames on first use."""
        if self._calibration is None:
            levels = []
            for frame in self._frames:
                levels.append(_rms(frame))
                self._index += 1
                if len(levels) >= self._calibration_frames:
                    break
            median = float(np.median(levels)) if levels else 0.0
            ambient = max(median, self._ambient_floor)
            self._calibration = {
                "ambient": ambient,
                "threshold": max(ambient * self._k, self._abs_min),
            }
        return dict(self._calibration)

    def _transients(self, threshold):
        """One (start, sharp, rms, stamp, now, loud_since) per frame.

        start is None unless a short sound has just ended on this frame; only a
        sharp one can be a clap. loud_since is the start of the sound still in
        progress, else None.
        """
        onset = None        # start time of the loud run in progress
        sharp = False       # its first frame had a high crest factor
        stamp = None        # arrival time of its first frame, if the source records it
        loudest = 0.0
        for frame in self._frames:
            now = self._index * _FRAME_SECONDS
            self._index += 1
            level = _rms(frame)
            if level > threshold:
                if onset is None:
                    onset, loudest = now, level
                    stamp = getattr(frame, "stamp", None)
                    sharp = float(np.max(np.abs(frame))) / level >= self._min_crest
                loudest = max(loudest, level)
                yield None, False, 0.0, None, now, onset
                continue
            start, onset = onset, None
            if start is not None and now - start > self._decay + _EPSILON:
                start = None
            yield start, sharp, loudest, stamp, now, None

    def __iter__(self):
        threshold = self.calibration()["threshold"]
        count = 0           # transients in the current run, dull ones too; 0 when none
        first = None        # (onset, rms) of a clap waiting for its partner
        last = 0.0          # onset of the run's latest transient
        event = None        # the run's double clap, held until the run is over
        deaf_until = 0.0
        for start, sharp, loudest, stamp, now, loud_since in self._transients(threshold):
            if start is not None:
                count, last = count + 1, start
                if not sharp or event is not None:
                    pass
                elif first is None or start - first[0] > self._max_gap + _EPSILON:
                    first = (start, loudest)
                elif start - first[0] >= self._min_gap - _EPSILON:
                    weaker = min(first[1], loudest)
                    event = {"kind": "clap", "score": round(1.0 - threshold / weaker, 3),
                             "t": round(start, 3)}
                    if stamp is not None:
                        event["onset_stamp"] = stamp
            if not count or now - last <= self._quiet + _EPSILON:
                continue
            # A sound that began inside the quiet period may still turn out to be a transient.
            if (loud_since is not None and loud_since - last <= self._quiet + _EPSILON
                    and now - loud_since <= self._decay + _EPSILON):
                continue
            if event is not None and count <= self._max_run and first[0] >= deaf_until:
                deaf_until = event["t"] + self._refractory
                yield event
            count, first, event = 0, None, None
        # The stream is over, so nothing more can join the run.
        if event is not None and count <= self._max_run and first[0] >= deaf_until:
            yield event

    def close(self):
        _close(self._frames)


class HotkeyTrigger:
    """Global ctrl+alt+j on Windows; yields {"kind": "hotkey", "onset_stamp"}."""

    name = "hotkey"

    _MODIFIERS = 0x0001 | 0x0002 | 0x4000  # alt, control, no auto-repeat
    _KEY = ord("J")
    _ID = 1
    _WM_QUIT = 0x0012
    _WM_HOTKEY = 0x0312

    def __init__(self):
        try:
            from ctypes import wintypes

            self._user32 = ctypes.WinDLL("user32", use_last_error=True)
            self._kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        except (AttributeError, ImportError, OSError, ValueError) as error:
            raise TriggerUnavailable(f"the global hotkey needs Windows: {error}") from error
        self._message_type = wintypes.MSG
        self._events = queue.Queue()
        self._ready = threading.Event()
        self._failure = None
        self._thread_id = None
        self._worker = threading.Thread(target=self._run, name="voice-hotkey", daemon=True)
        self._worker.start()
        if not self._ready.wait(5) or self._failure is not None:
            self.close()
            raise TriggerUnavailable(self._failure or "hotkey registration timed out")

    def _run(self):
        # A hotkey is delivered to the thread that registered it.
        try:
            message = self._message_type()
            pointer = ctypes.byref(message)
            self._user32.PeekMessageW(pointer, None, 0, 0, 0)  # creates the message queue
            self._thread_id = self._kernel32.GetCurrentThreadId()
            if not self._user32.RegisterHotKey(None, self._ID, self._MODIFIERS, self._KEY):
                self._failure = (
                    f"ctrl+alt+j could not be registered (error {ctypes.get_last_error()})")
                return
            self._ready.set()
            try:
                while self._user32.GetMessageW(pointer, None, 0, 0) > 0:
                    if message.message == self._WM_HOTKEY:
                        self._events.put(
                            {"kind": "hotkey", "onset_stamp": time.perf_counter()})
            finally:
                self._user32.UnregisterHotKey(None, self._ID)
        except Exception as error:  # reported by the constructor
            self._failure = f"hotkey thread failed: {error}"
        finally:
            self._ready.set()
            self._events.put(None)

    def __iter__(self):
        while True:
            try:
                event = self._events.get(timeout=0.2)  # a timeout lets ctrl+c through
            except queue.Empty:
                continue
            if event is None:
                return
            yield event

    def close(self):
        if self._worker.is_alive() and self._thread_id is not None:
            self._user32.PostThreadMessageW(self._thread_id, self._WM_QUIT, 0, 0)
            self._worker.join(2)


class WakeWordTrigger:
    """openWakeWord "hey jarvis"; yields {"kind": "wakeword", "score", "t"}."""

    name = "wakeword"

    def __init__(self, frames, threshold=WAKEWORD_THRESHOLD,
                 refractory_seconds=REFRACTORY_SECONDS):
        try:
            from openwakeword.model import Model

            self._model = Model(wakeword_models=[WAKEWORD_MODEL], inference_framework="onnx")
        except Exception as error:  # not installed, or its models are not downloaded
            raise TriggerUnavailable(f"openwakeword is unavailable: {error}") from error
        self._frames = iter(frames)
        self._threshold = threshold
        self._refractory = refractory_seconds

    def __iter__(self):
        pending = np.zeros(0, dtype=np.int16)
        consumed = 0
        deaf_until = 0.0
        for frame in self._frames:
            samples = (np.clip(frame, -1.0, 1.0) * 32767).astype(np.int16)
            pending = np.concatenate((pending, samples))
            consumed += FRAME_SAMPLES
            while pending.size >= WAKEWORD_SAMPLES:
                chunk, pending = pending[:WAKEWORD_SAMPLES], pending[WAKEWORD_SAMPLES:]
                score = float(max(self._model.predict(chunk).values()))
                now = (consumed - pending.size) / SAMPLE_RATE
                if score >= self._threshold and now >= deaf_until:
                    deaf_until = now + self._refractory
                    yield {"kind": "wakeword", "score": round(score, 3), "t": round(now, 3)}

    def close(self):
        _close(self._frames)


def audio_opt_in(flag=False):
    """True if the flag or the environment variable enables the audio triggers."""
    return bool(flag) or os.environ.get(OPT_IN_VARIABLE, "").strip() == "1"


def make_trigger(name, frames, experimental=False):
    """The trigger named by the argument or VOICE_TRIGGER, else the hotkey.

    clap and wakeword need experimental=True or the opt-in variable; without it they
    are refused on stderr and the hotkey is used. An unknown name also gets the hotkey,
    and an unavailable wake word the clap (opted in only). A hotkey that cannot be used
    raises TriggerUnavailable: there is no audio fallback for it. The result's .name is
    the trigger actually in use.
    """
    wanted = (name or os.environ.get("VOICE_TRIGGER") or DEFAULT_TRIGGER).strip().lower()
    if wanted in AUDIO_TRIGGERS and not audio_opt_in(experimental):
        print(f"voice: {REFUSED_REASON}", file=sys.stderr, flush=True)
        wanted = DEFAULT_TRIGGER
    try:
        if wanted == "clap":
            return ClapTrigger(frames)
        if wanted == "hotkey":
            return HotkeyTrigger()
        if wanted == "wakeword":
            return WakeWordTrigger(frames)
        raise TriggerUnavailable(f"unknown trigger {wanted!r}")
    except TriggerUnavailable as error:
        if wanted == "hotkey":
            raise
        reason = " ".join(str(error).split())
        fallback = "clap" if wanted == "wakeword" else DEFAULT_TRIGGER
        print(f"voice: {wanted} unavailable ({reason}); using {fallback}",
              file=sys.stderr, flush=True)
        return ClapTrigger(frames) if fallback == "clap" else HotkeyTrigger()
