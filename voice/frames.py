"""Frame sources: mono float32 frames of 20 ms at 16 kHz, from a WAV file or the mic.

The detector only sees an iterator of frames, so it is tuned on files and the
microphone is just another source. sounddevice is imported lazily.
"""

import wave

import numpy as np

from voice.audio import pick_input, resample

SAMPLE_RATE = 16000
FRAME_MS = 20
FRAME_SAMPLES = SAMPLE_RATE * FRAME_MS // 1000
FALLBACK_FACTOR = 3  # 48 kHz decimated to 16 kHz

_PRIVACY_MARKERS = ("permission", "access denied", "access is denied", "privacy",
                    "0x80070005", "unanticipated host error")


class MicUnavailable(RuntimeError):
    """The microphone cannot be opened."""


def wav_frames(path):
    """Frames from a 16-bit PCM WAV of any rate; the last one is zero-padded."""
    with wave.open(str(path), "rb") as wav:
        if wav.getsampwidth() != 2:
            raise ValueError(f"expected a 16-bit PCM WAV, got {8 * wav.getsampwidth()}-bit")
        rate, channels = wav.getframerate(), wav.getnchannels()
        samples = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2")
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    samples = resample(samples.astype(np.int16), rate, SAMPLE_RATE).astype(np.float32) / 32768.0
    for offset in range(0, samples.size, FRAME_SAMPLES):
        frame = samples[offset:offset + FRAME_SAMPLES]
        if frame.size < FRAME_SAMPLES:
            frame = np.pad(frame, (0, FRAME_SAMPLES - frame.size))
        yield frame


def _is_privacy_error(error):
    text = str(error).casefold()
    return isinstance(error, PermissionError) or any(m in text for m in _PRIVACY_MARKERS)


def _unavailable(error):
    if _is_privacy_error(error):
        return MicUnavailable(
            f"Windows microphone privacy may be blocking access ({error}); "
            "allow it in Settings > Privacy > Microphone, or use --wav")
    return MicUnavailable(f"the microphone could not be opened ({error}); use --wav")


def _open_input(backend, device):
    """(started stream, decimation factor)."""
    refusal = None
    for factor in (1, FALLBACK_FACTOR):
        stream = None
        try:
            stream = backend.InputStream(
                samplerate=SAMPLE_RATE * factor, device=device, channels=1,
                dtype="float32", blocksize=FRAME_SAMPLES * factor)
            stream.start()
            return stream, factor
        except Exception as error:  # PortAudioError, or whatever a fake raises
            if stream is not None:
                stream.close()
            if _is_privacy_error(error):
                raise _unavailable(error) from error
            refusal = error
    raise _unavailable(refusal) from refusal


def mic_frames(device=None, backend=None):
    """Frames from the microphone until the generator is closed.

    device is a sounddevice index or a name substring; None picks
    VOICE_INPUT_DEVICE or the default. backend stands in for sounddevice.
    """
    if backend is None:
        try:
            import sounddevice as backend

            if device is None or isinstance(device, str):
                device, _ = pick_input(device)
        except Exception as error:  # no PortAudio, or no input device
            raise _unavailable(error) from error
    stream, factor = _open_input(backend, device)
    try:
        while True:
            data, _overflowed = stream.read(FRAME_SAMPLES * factor)
            samples = np.asarray(data, dtype=np.float32).reshape(-1)
            if factor > 1:
                samples = samples.reshape(-1, factor).mean(axis=1)
            yield samples.copy()
    finally:
        try:
            stream.stop()
        finally:
            stream.close()
