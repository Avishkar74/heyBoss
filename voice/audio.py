"""Audio output and device selection on top of sounddevice.

sounddevice is imported lazily so that everything here can be tested with fake
devices and fake streams on a machine with no sound hardware.
"""

import os
import queue
import sys
import threading
import time

import numpy as np

CHIME_RATE = 22050
CHIME_TONES_HZ = (880.0, 1318.5)
CHIME_SECONDS = 0.15  # both tones together
BLOCK_SECONDS = 0.05  # how quickly stop() takes effect inside a chunk
FALLBACK_RATES = (48000, 44100)


class AudioUnavailable(RuntimeError):
    """No usable audio device."""


def _sounddevice():
    import sounddevice

    return sounddevice


def list_devices(backend=None):
    """One dict per device: index, name, channel counts and default flags."""
    backend = backend or _sounddevice()
    default_in, default_out = backend.default.device
    return [
        {
            "index": index,
            "name": info["name"],
            "in_channels": info["max_input_channels"],
            "out_channels": info["max_output_channels"],
            "default_input": index == default_in,
            "default_output": index == default_out,
        }
        for index, info in enumerate(backend.query_devices())
    ]


def _pick(kind, name_substring, devices):
    env_name = f"VOICE_{kind.upper()}_DEVICE"
    wanted = (name_substring or os.environ.get(env_name) or "").strip()
    if devices is None:
        devices = list_devices()
    channels = "in_channels" if kind == "input" else "out_channels"
    usable = [device for device in devices if device[channels] > 0]
    if wanted:
        for device in usable:
            if wanted.casefold() in device["name"].casefold():
                return device["index"], device["name"]
        print(f"voice: no {kind} device matches {wanted!r}; using the default", file=sys.stderr)
    for device in usable:
        if device[f"default_{kind}"]:
            return device["index"], device["name"]
    if usable:
        return usable[0]["index"], usable[0]["name"]
    raise AudioUnavailable(f"no {kind} device found")


def pick_output(name_substring=None, devices=None):
    """(index, name): the argument, else VOICE_OUTPUT_DEVICE, else the default."""
    return _pick("output", name_substring, devices)


def pick_input(name_substring=None, devices=None):
    """(index, name): the argument, else VOICE_INPUT_DEVICE, else the default."""
    return _pick("input", name_substring, devices)


def resample(samples, source_rate, target_rate):
    """Linear resampling of mono int16 audio."""
    samples = np.asarray(samples, dtype=np.int16).reshape(-1)
    if source_rate == target_rate or samples.size == 0:
        return samples
    length = int(round(samples.size * target_rate / source_rate))
    positions = np.arange(length) * (source_rate / target_rate)
    values = np.interp(positions, np.arange(samples.size), samples)
    return np.rint(values).astype(np.int16)


def _default_stream(sample_rate, device):
    return _sounddevice().OutputStream(
        samplerate=sample_rate, device=device, channels=1, dtype="int16")


def _device_rate(device):
    try:
        return int(_sounddevice().query_devices(device, "output")["default_samplerate"])
    except Exception:  # only a hint; the fixed fallback rates still get tried
        return None


def _open_stream(stream_factory, sample_rate, device):
    """(started stream, the rate it accepted)."""
    factory = stream_factory or _default_stream
    refusal = None
    rates = [sample_rate]
    index = 0
    while index < len(rates):
        rate = rates[index]
        index += 1
        stream = None
        try:
            stream = factory(rate, device)
            stream.start()
            return stream, rate
        except Exception as error:  # PortAudioError, or whatever a fake raises
            refusal = error
            if stream is not None:
                stream.close()
        if index == 1:
            preferred = _device_rate(device) if stream_factory is None else None
            for other in (preferred, *FALLBACK_RATES):
                if other and other not in rates:
                    rates.append(other)
    raise AudioUnavailable(f"output device refused every sample rate: {refusal}") from refusal


def play(samples_int16, sample_rate, device=None, stream_factory=None):
    """Play mono int16 audio and block until it has been heard."""
    stream, rate = _open_stream(stream_factory, sample_rate, device)
    try:
        data = np.ascontiguousarray(resample(samples_int16, sample_rate, rate))
        if data.size:
            stream.write(data)
        stream.stop()  # drains what is still buffered
    finally:
        stream.close()


def chime_samples(sample_rate=CHIME_RATE):
    """Two short sine tones with faded edges so they do not click."""
    length = int(sample_rate * CHIME_SECONDS / len(CHIME_TONES_HZ))
    fade = max(1, length // 10)
    envelope = np.ones(length)
    envelope[:fade] = np.linspace(0.0, 1.0, fade)
    envelope[-fade:] = np.linspace(1.0, 0.0, fade)
    seconds = np.arange(length) / sample_rate
    tones = [0.3 * 32767 * envelope * np.sin(2 * np.pi * hz * seconds) for hz in CHIME_TONES_HZ]
    return np.concatenate(tones).astype(np.int16)


def chime(device=None, stream_factory=None):
    play(chime_samples(), CHIME_RATE, device, stream_factory)


class Playback:
    """Plays queued int16 chunks on a worker thread.

    stop() starts a new generation: everything queued before it is dropped. A
    producer that passes the generation it started with to put() cannot add
    audio after a stop().

    first_audio_at is the time.perf_counter() value taken just before the first
    block is handed to the stream. last_end is the time.monotonic() value taken
    when audio last finished (or was cut off), None if nothing has played.
    """

    def __init__(self, device=None, stream_factory=None):
        self._device = device
        self._stream_factory = stream_factory
        self._queue = queue.Queue()
        self._idle = threading.Condition()
        self._pending = 0
        self._generation = 0
        self._error = None
        self._closed = False
        self._stream = None
        self._running = False
        self._source_rate = None
        self._rate = None
        self.first_audio_at = None
        self.last_end = None
        self._worker = threading.Thread(target=self._run, name="voice-playback", daemon=True)
        self._worker.start()

    @property
    def generation(self):
        return self._generation

    @property
    def busy(self):
        return self._pending > 0

    def put(self, chunk, rate, generation=None):
        samples = np.array(chunk, dtype=np.int16).reshape(-1)
        with self._idle:
            if self._closed:
                raise RuntimeError("playback is closed")
            if generation is None:
                generation = self._generation
            if generation != self._generation or samples.size == 0:
                return
            self._pending += 1
            self._queue.put((generation, samples, rate))

    def finish(self, timeout=None):
        """Wait for the queue to drain; re-raises a playback failure."""
        with self._idle:
            drained = self._idle.wait_for(lambda: self._pending == 0, timeout)
            error, self._error = self._error, None
        if error is not None:
            raise error
        return drained

    def stop(self):
        """Drop the current and queued audio without waiting."""
        with self._idle:
            self._generation += 1

    def close(self):
        with self._idle:
            if self._closed:
                return
            self._closed = True
            self._generation += 1
            self._queue.put(None)
        self._worker.join()

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        self.close()

    def quiet_for(self, ms=300):
        """True when nothing is queued and audio ended at least ms ago."""
        if self.busy:
            return False
        return self.last_end is None or time.monotonic() - self.last_end >= ms / 1000

    def wait_quiet(self, ms=300):
        """Block until quiet_for(ms), so a listener does not hear the speaker."""
        while not self.quiet_for(ms):
            time.sleep(0.01)

    def _run(self):
        while True:
            item = self._queue.get()
            if item is None:
                break
            generation, samples, rate = item
            try:
                if generation == self._generation and self._error is None:
                    self._write(generation, samples, rate)
                self._settle(generation)
            except Exception as error:  # surfaced by finish()
                self._error = error
                self._discard_stream()
            finally:
                with self._idle:
                    self._pending -= 1
                    self._idle.notify_all()
        self._discard_stream()

    def _write(self, generation, samples, rate):
        if self._stream is None or rate != self._source_rate:
            self._discard_stream()
            self._stream, self._rate = _open_stream(self._stream_factory, rate, self._device)
            self._source_rate = rate
            self._running = True
        elif not self._running:
            self._stream.start()
            self._running = True
        data = np.ascontiguousarray(resample(samples, rate, self._rate))
        block = max(1, int(self._rate * BLOCK_SECONDS))
        for offset in range(0, data.size, block):
            if generation != self._generation:
                return
            if self.first_audio_at is None:
                self.first_audio_at = time.perf_counter()
            self._stream.write(data[offset:offset + block])

    def _settle(self, generation):
        """Cut off a stopped stream, or drain it once the queue is empty."""
        if not self._running:
            return
        if generation != self._generation:
            self._stream.abort()
        elif self._queue.empty():
            self._stream.stop()
        else:
            return
        self._running = False
        self.last_end = time.monotonic()

    def _discard_stream(self):
        stream, self._stream = self._stream, None
        if stream is None:
            return
        if self._running:
            self._running = False
            self.last_end = time.monotonic()
        try:
            stream.close()
        except Exception as error:
            self._error = self._error or error
