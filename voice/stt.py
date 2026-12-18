"""Speech to text: question capture and faster-whisper. python -m voice.stt --wav FILE

faster-whisper is imported lazily so that this module imports without it. Nothing
here logs audio or transcripts; --wav prints the text because that is its job.
"""

import argparse
import pathlib
import sys

import numpy as np

from voice.frames import SAMPLE_RATE, wav_frames

MODEL_NAME = "base.en"
MODEL_ROOT = pathlib.Path(__file__).with_name("models") / "whisper"

VAD_WINDOW = 512            # samples per Silero probability
VAD_THRESHOLD = 0.5
MIN_SPEECH_WINDOWS = 3      # about 100 ms, so that one click is not a question
CHECK_EVERY_FRAMES = 5      # run the VAD every 100 ms
END_SILENCE_SECONDS = 0.8
NO_SPEECH_SECONDS = 5.0
MAX_SECONDS = 12.0


class SttUnavailable(RuntimeError):
    """Speech to text cannot be used on this machine."""


def silero_probabilities(samples):
    """One speech probability per whole 512-sample window."""
    from faster_whisper.vad import get_vad_model

    usable = samples.size - samples.size % VAD_WINDOW
    if not usable:
        return np.zeros(0)
    return np.asarray(get_vad_model()(samples[:usable])).reshape(-1)


def capture_question(frames, max_seconds=MAX_SECONDS, speech_probs=None):
    """Record from frames until 800 ms of silence follows speech.

    Returns float32 samples, or an empty array if nobody spoke within 5 s (or
    before the frames ran out or max_seconds passed). Time is counted in audio,
    not on the wall clock.
    """
    speech_probs = speech_probs or silero_probabilities
    parts, total, count = [], 0, 0
    voiced = np.zeros(0, dtype=int)
    samples = np.zeros(0, dtype=np.float32)
    for frame in frames:
        parts.append(np.asarray(frame, dtype=np.float32))
        total += parts[-1].size
        count += 1
        full = total >= max_seconds * SAMPLE_RATE
        if count % CHECK_EVERY_FRAMES and not full:
            continue
        samples = np.concatenate(parts)
        voiced = np.flatnonzero(speech_probs(samples) >= VAD_THRESHOLD)
        if voiced.size >= MIN_SPEECH_WINDOWS:
            silent = total - (int(voiced[-1]) + 1) * VAD_WINDOW
            if silent >= END_SILENCE_SECONDS * SAMPLE_RATE:
                return samples
        elif total >= NO_SPEECH_SECONDS * SAMPLE_RATE:
            return np.zeros(0, dtype=np.float32)
        if full:
            break
    if parts and samples.size != total:  # the frames ran out between two checks
        samples = np.concatenate(parts)
        voiced = np.flatnonzero(speech_probs(samples) >= VAD_THRESHOLD)
    if voiced.size >= MIN_SPEECH_WINDOWS:
        return samples
    return np.zeros(0, dtype=np.float32)


class Transcriber:
    """faster-whisper base.en, loaded once from voice/models/whisper and warmed."""

    def __init__(self, model_root=None):
        root = pathlib.Path(model_root or MODEL_ROOT)
        if not root.is_dir():
            raise SttUnavailable(f"Whisper model folder is missing: {root}")
        try:
            from faster_whisper import WhisperModel

            self._model = WhisperModel(
                MODEL_NAME, device="cpu", compute_type="int8",
                download_root=str(root), local_files_only=True)
            # Without vad_filter, or the silence would be dropped before the model ran.
            self._run(np.zeros(SAMPLE_RATE, dtype=np.float32), vad_filter=False)
        except Exception as error:  # not installed, or the model is absent or damaged
            raise SttUnavailable(
                f"Whisper {MODEL_NAME} could not load from {root}: {error}") from error

    def _run(self, samples, vad_filter):
        segments, _info = self._model.transcribe(
            samples, language="en", vad_filter=vad_filter, without_timestamps=True,
            condition_on_previous_text=False)
        return " ".join(segment.text.strip() for segment in segments).strip()

    def transcribe(self, samples):
        """Text for 16 kHz mono samples, float in [-1, 1] or int16."""
        samples = np.asarray(samples)
        if samples.dtype == np.int16:
            samples = samples.astype(np.float32) / 32768.0
        if not samples.size:
            return ""
        return self._run(samples.astype(np.float32), vad_filter=True)


def read_wav(path):
    parts = list(wav_frames(path))
    return np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m voice.stt", description=__doc__)
    parser.add_argument("--wav", required=True, type=pathlib.Path)
    args = parser.parse_args(argv)
    try:
        samples = read_wav(args.wav)
        print(Transcriber().transcribe(samples), flush=True)
    except KeyboardInterrupt:
        return 130
    except Exception as error:  # one readable line instead of a traceback
        print(f"voice: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
