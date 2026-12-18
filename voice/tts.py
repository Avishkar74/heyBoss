"""Text to speech: Piper (default), Windows SAPI (fallback), edge-tts (opt-in)."""

import abc
import asyncio
import io
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import wave

import numpy as np

PIPER_MODEL = pathlib.Path(__file__).with_name("models") / "piper" / "en_US-lessac-medium.onnx"
EDGE_VOICE = "en-US-GuyNeural"
EDGE_RATE = 24000
SAPI_TIMEOUT_SECONDS = 120
WARM_TEXT = "Ready."

_ENDERS = ".!?"
_CLOSERS = "\"')]"

# Paths travel in environment variables so that no text is ever parsed as script.
_SAPI_SCRIPT = (
    "$ErrorActionPreference = 'Stop'; "
    "Add-Type -AssemblyName System.Speech; "
    "$text = [IO.File]::ReadAllText($env:VOICE_SAPI_TEXT, [Text.Encoding]::UTF8); "
    "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
    "try { $synth.SetOutputToWaveFile($env:VOICE_SAPI_WAV); $synth.Speak($text) } "
    "finally { $synth.Dispose() }"
)


class TtsUnavailable(RuntimeError):
    """The engine cannot be used on this machine."""


def split_sentences(text):
    """Split after . ! ? (plus closing quotes or brackets) before space, and at newlines."""
    sentences = []
    for line in text.splitlines():
        start = index = 0
        while index < len(line):
            if line[index] not in _ENDERS:
                index += 1
                continue
            end = index + 1
            while end < len(line) and line[end] in _ENDERS + _CLOSERS:
                end += 1
            if end == len(line) or line[end].isspace():
                sentences.append(line[start:end])
                start = end
            index = end
        sentences.append(line[start:])
    return [sentence.strip() for sentence in sentences if sentence.strip()]


class Tts(abc.ABC):
    name = "tts"

    @abc.abstractmethod
    def stream(self, text):
        """Yield (int16 numpy array, sample_rate), one per synthesized piece."""

    def warm(self):
        """Pay any first-synthesis cost now; nothing to do for most engines."""

    def speak(self, text, playback):
        """Queue the text on playback and return the number of sentences queued.

        Does not wait for the audio; call playback.finish() for that. Stops
        synthesizing once playback.stop() is called.
        """
        generation = playback.generation
        count = 0
        for chunk, rate in self.stream(text):
            if playback.generation != generation:
                break
            playback.put(chunk, rate, generation)
            count += 1
        return count


class PiperStream(Tts):
    name = "piper"

    def __init__(self, model_path=None):
        model = pathlib.Path(model_path or PIPER_MODEL)
        config = pathlib.Path(f"{model}.json")
        for path in (model, config):
            if not path.is_file() or path.stat().st_size == 0:
                raise TtsUnavailable(f"Piper voice file missing or empty: {path}")
        try:
            from piper_tts import PiperVoice

            self._voice = PiperVoice.load(model, config_path=config)
        except Exception as error:  # not installed, or a half-downloaded model
            raise TtsUnavailable(f"Piper could not load: {error}") from error

    def warm(self):
        """Synthesize a throwaway string and discard the audio."""
        for _ in self.stream(WARM_TEXT):
            pass

    def stream(self, text):
        if not text.strip():
            return
        for chunk in self._voice.synthesize(text):
            yield chunk.audio_int16_array, chunk.sample_rate


def _read_wav(path):
    with wave.open(str(path), "rb") as wav:
        if wav.getsampwidth() != 2:
            raise TtsUnavailable(f"expected 16-bit audio, got {8 * wav.getsampwidth()}-bit")
        rate, channels = wav.getframerate(), wav.getnchannels()
        samples = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2")
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    return samples.astype(np.int16), rate


class Sapi(Tts):
    """Windows System.Speech: the whole text in one PowerShell run."""

    name = "sapi"

    def stream(self, text):
        if not text.strip():
            return
        with tempfile.TemporaryDirectory(prefix="voice-sapi-") as folder:
            source = pathlib.Path(folder) / "text.txt"
            target = pathlib.Path(folder) / "speech.wav"
            source.write_text(text, encoding="utf-8")
            env = {**os.environ, "VOICE_SAPI_TEXT": str(source), "VOICE_SAPI_WAV": str(target)}
            try:
                subprocess.run(
                    ["powershell", "-NoProfile", "-NonInteractive", "-Command", _SAPI_SCRIPT],
                    env=env, check=True, capture_output=True, stdin=subprocess.DEVNULL,
                    timeout=SAPI_TIMEOUT_SECONDS)
            except (OSError, subprocess.SubprocessError) as error:
                detail = (getattr(error, "stderr", None) or b"").decode(errors="replace").strip()
                raise TtsUnavailable(f"SAPI failed: {detail or error}") from error
            audio = _read_wav(target)
        yield audio

    def speak(self, text, playback):
        queued = super().speak(text, playback)
        return len(split_sentences(text)) if queued else 0


class EdgeTts(Tts):
    """Microsoft's online voices. Needs the network; MP3 is decoded with PyAV."""

    name = "edge"

    def __init__(self, voice=EDGE_VOICE):
        try:
            import av
            import edge_tts
        except ImportError as error:
            raise TtsUnavailable(f"edge needs edge_tts and av: {error}") from error
        self._av = av
        self._edge_tts = edge_tts
        self._voice = voice

    async def _fetch(self, sentence):
        data = bytearray()
        async for message in self._edge_tts.Communicate(sentence, self._voice).stream():
            if message["type"] == "audio":
                data.extend(message["data"])
        return bytes(data)

    def _decode(self, data):
        resampler = self._av.AudioResampler(format="s16", layout="mono", rate=EDGE_RATE)
        parts = []
        with self._av.open(io.BytesIO(data)) as container:
            for frame in container.decode(audio=0):
                parts.extend(out.to_ndarray().reshape(-1) for out in resampler.resample(frame))
        parts.extend(out.to_ndarray().reshape(-1) for out in resampler.resample(None))
        return np.concatenate(parts) if parts else np.zeros(0, dtype=np.int16)

    def stream(self, text):
        for sentence in split_sentences(text):
            yield self._decode(asyncio.run(self._fetch(sentence))), EDGE_RATE


ENGINES = {"piper": PiperStream, "edge": EdgeTts, "sapi": Sapi}


def make_tts(name=None):
    """The engine named by the argument or VOICE_TTS, else Piper; SAPI if it is unavailable.

    The result's .name is the engine actually in use; .load_ms is how long it
    took to construct, including a failed first choice; .warm_ms is the warm-up
    that follows, which load_ms does not include.
    """
    wanted = (name or os.environ.get("VOICE_TTS") or "piper").strip().lower()
    started = time.perf_counter()
    try:
        if wanted not in ENGINES:
            raise TtsUnavailable(f"unknown engine {wanted!r}")
        engine = ENGINES[wanted]()
    except TtsUnavailable as error:
        reason = " ".join(str(error).split())
        print(f"voice: {wanted} unavailable ({reason}); using sapi", file=sys.stderr, flush=True)
        engine = ENGINES["sapi"]()
    loaded = time.perf_counter()
    engine.load_ms = (loaded - started) * 1000
    try:
        engine.warm()
    except Exception as error:  # speaking will report it if it is permanent
        reason = " ".join(str(error).split())
        print(f"voice: warm-up failed ({reason})", file=sys.stderr, flush=True)
    engine.warm_ms = (time.perf_counter() - loaded) * 1000
    return engine
