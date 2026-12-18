"""Write the trigger test audio: python -m voice.tools.make_clap_fixtures

These WAVs are SYNTHETIC stand-ins generated from a fixed seed. They are not
recordings of the user, of a real clap, of real speech or of a real room, so
passing on them says nothing about how the detector behaves at a real microphone.
"""

import json
import pathlib
import sys
import wave

import numpy as np

RATE = 16000
SEED = 20261218
NOISE_RMS = 0.004
CLAP_PEAK = 0.8
FIRST_CLAP = 2.005  # just after the 2 s used for calibration
CLAP_GAP = 0.3
TESTS = pathlib.Path(__file__).resolve().parents[1] / "tests"


def noise(rng, seconds, rms=NOISE_RMS):
    """Pink-ish noise: white noise with a 1/sqrt(f) spectrum."""
    size = int(round(seconds * RATE))
    spectrum = np.fft.rfft(rng.standard_normal(size))
    spectrum /= np.sqrt(np.maximum(np.fft.rfftfreq(size, 1 / RATE), 20.0))
    spectrum[0] = 0
    samples = np.fft.irfft(spectrum, size)
    return samples * (rms / np.sqrt(np.mean(samples ** 2)))


def add_clap(samples, rng, at, peak=CLAP_PEAK):
    """Mix a 5 ms noise burst with a fast exponential decay into samples."""
    size = int(0.005 * RATE)
    burst = rng.choice((-1.0, 1.0), size) * rng.uniform(0.5, 1.0, size)
    burst *= np.exp(-np.arange(size) / (0.0015 * RATE))
    start = int(round(at * RATE))
    samples[start:start + size] += burst * (peak / np.max(np.abs(burst)))


def claps(times, seconds, seed=SEED, peak=CLAP_PEAK, noise_rms=NOISE_RMS):
    rng = np.random.default_rng(seed)
    samples = noise(rng, seconds, noise_rms)
    for at in times:
        add_clap(samples, rng, at, peak)
    return samples


def speech_like(seed=SEED):
    """2 s of noise, then loud tones swelling and fading four times a second."""
    samples = noise(np.random.default_rng(seed), 6.0)
    start = 2 * RATE
    seconds = np.arange(samples.size - start) / RATE
    envelope = 0.5 * (1 - np.cos(2 * np.pi * 4 * seconds))
    tones = sum(level * np.sin(2 * np.pi * hz * seconds)
                for hz, level in ((180, 0.25), (360, 0.15), (720, 0.1)))
    samples[start:] += envelope * tones
    return samples


def fixtures():
    """File name to float samples."""
    return {
        "room_noise.wav": noise(np.random.default_rng(SEED), 4.0),
        "double_clap.wav": claps((FIRST_CLAP, FIRST_CLAP + CLAP_GAP), 4.3),
        "single_clap.wav": claps((FIRST_CLAP,), 4.0, seed=SEED + 1),
        "speech_like.wav": speech_like(),
    }


def write_wav(path, samples, rate=RATE):
    data = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(data.tobytes())


def write_fixtures(folder=TESTS):
    folder = pathlib.Path(folder)
    for name, samples in fixtures().items():
        write_wav(folder / name, samples)
    return [folder / name for name in fixtures()]


def main():
    for path in write_fixtures():
        print(json.dumps({"wrote": path.name, "bytes": path.stat().st_size}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
