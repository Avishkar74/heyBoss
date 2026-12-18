# Jarvis voice layer on Windows 11 — stack decision and build plan

Researched 18 Dec 2026 by reading the actual repos, PyPI file lists and docs listed at the end.
Anything marked **(unverified)** was not confirmed from a repo or official doc — check it before relying on it.

---

## 1. The recommendation

**Build a Python sidecar in a `voice/` folder, spawned by the existing Node project, talking JSON-lines over stdio.**
The voice layer is ears and mouth only. The brain stays in the harness that already produces the run record.

| Piece | Choice | Why |
|---|---|---|
| Trigger | **Double-clap detector** (≈60 lines, no model) for the demo; openWakeWord `hey jarvis` behind a flag; `ctrl+alt+j` hotkey as the never-fails fallback | Nothing to install, nothing to download, and a false positive is harmless (it just re-triggers) |
| STT | **faster-whisper 1.2.1**, `base.en`, `compute_type="int8"`, warm-loaded at start | One pip install, wheels only, no compiler, and PyAV bundles FFmpeg so nothing else is needed |
| TTS | **Piper 1.9.2** (`piper-tts`), voice `en_US-lessac-medium`, synthesized sentence-by-sentence and played as it goes | Real Windows wheel, embeds espeak-ng, fully offline, streams per sentence |
| Voice upgrade | **edge-tts 7.4.2** behind `VOICE_TTS=edge` | Noticeably better voice, one flag, mp3 straight out — but needs internet and is an unofficial endpoint |
| Fallback | **Windows SAPI** via PowerShell | Zero install, works when everything else fails |
| Answer | **Stays in Node** | The run record is already there; don't build a second brain |

Why not the all-Node option: `sherpa-onnx-node` 2.0.4 (Apache-2.0, zero deps, prebuilt binaries) genuinely covers KWS + VAD + ASR + TTS in one npm install, and it is the right answer if Python is unwanted. It loses here because its English wake-word model needs a BPE keyword file authored by hand, the mic capture path adds another native module (`node-cpal`), and its API is on 2.0.x with fast churn. Python's four packages are the path every reference project below walks.

---

## 2. Trigger: clap vs openWakeWord

### Plain clap / transient detector
- **What it is:** read the mic at 16 kHz mono int16, compute frame RMS + spectral flatness, fire when two onsets land 120–400 ms apart and both are well above a threshold calibrated from 2 s of room noise.
- **Windows install reality:** none. `sounddevice` 0.5.6 ships a `win_amd64` wheel that bundles PortAudio; `numpy` completes it. Two pip installs, no model files, no network.
- **Reliability to demo:** high in a quiet room; the failure mode is a *false positive* (a door, a keyboard clack), which just re-triggers and is invisible on camera. It degrades in a noisy room and when Windows audio "enhancements" or AGC squash the transient.
- **Verdict:** the best *demo* trigger. Cheap, deterministic, and reads as magic on video.

### openWakeWord, `hey jarvis`
- **What it is:** dscripka/openWakeWord v0.6.0 (Feb 2024, 3.0k stars, Apache-2.0 code). Six pre-trained models including `hey jarvis`. 80 ms frames, score 0–1 per frame. Author's target: **<5% false rejects, <0.5 false accepts per hour** at a tuned threshold.
- **Windows install reality (this is the part that bites):**
  - `pip install openwakeword` works (0.6.0 is a `py3-none-any` wheel), but `tflite-runtime` has no Windows build, so you must force the ONNX path — every model you load must be a `.onnx`.
  - You must call `openwakeword.utils.download_models()` even when you supply your own model, or the melspectrogram/embedding models are missing.
  - The mic frame must be exactly 16 kHz, mono, int16, ideally **1280 samples (80 ms)**. Wrong dtype or frame size gives `ONNXRuntimeError ... Invalid input shape: {1}` — this is open issue #187, open since Jul 2024, and the resolution in the thread is exactly the three points above.
  - Pre-trained models are licensed **CC-BY-NC-SA 4.0** (non-commercial). Fine for a personal tool; a blocker if this ever ships.
- **Verdict:** the better *product* trigger, and still demoable — but its failure mode is a **false reject**, which is visible on camera and costs a retake.

**Recommendation:** implement one `TriggerBackend` interface with three implementations and pick by env var. Demo with clap, keep the hotkey loaded, ship wake word when the demo is already in the can.

---

## 3. Speech to text

| | faster-whisper 1.2.1 | whisper.cpp 1.9.6 |
|---|---|---|
| Engine | CTranslate2, Python package | C++ binary, ggml models |
| Windows install | `pip install faster-whisper` — wheels for `ctranslate2`, `av`, `tokenizers`, `onnxruntime` all exist for `win_amd64` | Build with CMake + Visual Studio Build Tools, or use a third-party prebuilt binary. The README lists Windows (MSVC and MinGW) as supported; I did **not** confirm a first-party prebuilt Windows binary on the v1.9.6 release page **(unverified)** |
| ffmpeg needed | No — PyAV bundles the FFmpeg libs | Yes for mp3/ogg input; WAV only otherwise |
| Measured CPU speed | **small**, int8, 8 threads, i7-12700K: 13 min of audio in **1m42s** (≈7.6× realtime) → a 6 s question ≈ **0.8 s** | **small**, fp32, 8 threads, same box: 13 min in **2m05s** (≈6.2×). Quantized `q5_0` models are supported and should be faster (no number published) **(unverified)** |
| Model size on disk | `base.en` ~150 MB, `small.en` ~490 MB **(unverified sizes)** | same weights, quantized smaller |
| Extras | Silero VAD built in (`vad_filter=True`), word timestamps | `whisper-stream` real-time example (needs SDL2) |

Both numbers above come from the benchmark table in faster-whisper's own README, so read the whisper.cpp row as "same harness, different engine".

**Recommendation:** faster-whisper with `base.en`. Start with `base.en`; if the follow-up question mis-hears in testing, switch one string to `small.en` — it is ~3× slower per second of audio **(unverified)** and still under 3 s for a short question. Pre-load the model at sidecar start so the first question doesn't pay the load.

---

## 4. Text to speech

| | Piper 1.9.2 | Kokoro (kokoro-onnx 0.6.1) | edge-tts 7.4.2 | Windows SAPI |
|---|---|---|---|---|
| Quality | Good, clearly synthetic | Best fully-offline; natural prosody | Best overall (neural), noticeably human | Poor on Win11 (old SAPI5 voices) |
| Windows install | `pip install piper-tts` — **`piper_tts-1.9.2-cp39-abi3-win_amd64.whl` exists**, and the engine embeds espeak-ng so nothing else to install. Voice via `python -m piper_tts.download_voices en_US-lessac-medium` | `kokoro` pip drags in torch (multi-GB). `kokoro-onnx` avoids torch but needs `espeakng-loader` + `phonemizer`, plus a ~300 MB model (80 MB quantized) | `pip install edge-tts` — pure Python | Nothing. `pyttsx3`, or a PowerShell one-liner |
| Offline | Yes | Yes | **No** | Yes |
| CPU cost | Fast; per-sentence streaming built in (`PiperVoice.synthesize` yields one chunk per sentence) | ~1.3 s for a short sentence, ~2.2 s for a long one on CPU (measured in Shumy52/jarvis's README) | ~1 s per request + network | Instant |
| Output format | WAV / raw PCM. **No mp3 or ogg** — needs ffmpeg for a Telegram voice note | WAV | **mp3 directly** | WAV via PowerShell |
| Licence | Engine GPL-3.0-or-later; each voice has its own licence | Code MIT / weights Apache-2.0 | LGPL/MIT code, unofficial Microsoft endpoint | OS |

**Telegram note:** `sendVoice` wants OGG/OPUS (mp3 lands on `sendAudio` and renders as a music player, not a voice bubble) — confirm against the current Bot API docs before building that path. Piper → ffmpeg: `ffmpeg -i in.wav -c:a libopus -b:a 48k -ac 1 out.ogg`. edge-tts skips the WAV step but still needs the transcode for a true voice note.

**Recommendation:** Piper as the default. Record the demo with edge-tts if the network is stable — it is a one-line backend swap and the voice quality difference is the most audible thing in a 3-minute video. Keep SAPI wired as `VOICE_TTS=sapi` and test it once on the actual laptop.

---

## 5. Reference projects: what to take, what rules them out

| Repo | Take | Rules it out |
|---|---|---|
| **dh3b/ai-voice-stack** (MIT, Python) | The turn-latency instrumentation (it logs endpoint→first-token→first-audio for every turn — copy that), and the config-driven wake/STT/TTS wiring in `pipeline.py` | Installer builds llama.cpp and needs a C++ toolchain (CUDA on Windows), and it brings an LLM we don't need |
| **equivocum/openbutler** (Rust, AGPL-3.0) | The **file-bus** pattern: any process drives speech/UI by writing a JSON file, so Node never holds an audio handle. Also its sha256-pinned model download manifest | Rust workspace built inside a Fedora `toolbox` container, ALSA/PipeWire audio, requires the `opencode` CLI. AGPL |
| **Shumy52/jarvis** (Linux, self-described 80% LLM-written) | `make doctor` / `make smoke` diagnostic commands, and "decide routing in code, not in the model" | Docker Compose + Ollama + GPU assumptions, Linux only, 0 stars |
| **Cjayy77/chuchote** (MIT, `pip install chuchote`) | **Closest match to this build.** Copy its shape: `chuchote doctor`, `--wake-threshold`, a confirmation chime, `--barge-in wake|vad|off`, and its **`scripts/install.ps1`** — proof this exact stack installs on Windows from PowerShell | Hard-wires Ollama as the brain; always-listening loop with no "speak this exact text now" entry point |
| **rogeriochaves/bmo** (81 stars, Python) | Clean backend-swap CLI (`-tts piper|elevenlabs|native`, `-sr whisper|whisper-cpp`) — the shape our `VOICE_TTS`/`VOICE_STT` env vars should take | macOS/Raspberry Pi only, needs OpenAI + Picovoice keys, three years old |

---

## 6. File layout and protocol

```
voice/
  main.py          state machine + JSON-lines protocol on stdio (IDLE → BRIEFING → FOLLOWUP → ANSWER)
  audio.py         sounddevice in/out, 16 kHz mono int16, ring buffer, device pick, RMS calibration
  trigger.py       TriggerBackend: ClapTrigger | WakeWordTrigger | HotkeyTrigger
  stt.py           warm-loaded faster-whisper; endpointed capture (energy VAD, 800 ms silence) → text
  tts.py           PiperStream (per-sentence synth → sd.play) | EdgeTts | Sapi
  briefing.py      run record JSON → spoken script (template, no LLM, ≤140 words)
  protocol.md      the contract below, for whoever writes the Node side
  requirements.txt pinned
  models/          piper voice + whisper model, git-ignored, fetched by setup.ps1
src/voice/bridge.mjs   Node: spawn the sidecar, send the briefing, answer the question
scripts/setup.ps1      venv + pip + model downloads, idempotent
```

**Protocol (one JSON object per line, both directions):**

```jsonc
// Node → Python
{"cmd":"briefing","id":"run-123","text":"Good morning. Overnight…","listen":true}
{"cmd":"answer","id":"run-123","text":"Two attempts were rejected…"}
{"cmd":"speak","text":"Anything else?"}
{"cmd":"stop"}
// Python → Node
{"ev":"ready","input":"Microphone Array (Realtek)","output":"Speakers (Realtek)"}
{"ev":"trigger","kind":"clap","score":0.87}
{"ev":"speaking","id":"run-123"}
{"ev":"question","id":"run-123","text":"what got rejected"}
{"ev":"done","id":"run-123"}
{"ev":"error","where":"stt","message":"…"}
```

Node owns the answer. The sidecar never invents content; if `answer` never arrives, it says "I don't have that" and stops.

---

## 7. Packages and commands

```powershell
# from the repo root, PowerShell
py -3.12 -m venv voice\.venv
voice\.venv\Scripts\python.exe -m pip install --upgrade pip
voice\.venv\Scripts\python.exe -m pip install `
  "sounddevice==0.5.6" "numpy>=2.0" "faster-whisper==1.2.1" "piper-tts==1.9.2"
# optional, one at a time
voice\.venv\Scripts\python.exe -m pip install "openwakeword==0.6.0"      # wake word
voice\.venv\Scripts\python.exe -m pip install "edge-tts==7.4.2"         # nicer voice
voice\.venv\Scripts\python.exe -m pip install keyboard                  # global hotkey

# voice model (~tens of MB) into the repo
voice\.venv\Scripts\python.exe -m piper_tts.download_voices en_US-lessac-medium --data-dir voice\models\piper

# pre-download whisper so the demo never waits on HuggingFace
voice\.venv\Scripts\python.exe -c "from faster_whisper import WhisperModel; WhisperModel('base.en', device='cpu', compute_type='int8', download_root=r'voice\models\whisper')"

# smoke test
voice\.venv\Scripts\python.exe -m voice.main --self-test
```

Use **Python 3.11 or 3.12** for the venv, not 3.13: `onnxruntime` and `av` publish 3.13 wheels, but `ctranslate2` has historically lagged. Pin the venv's interpreter explicitly rather than trusting whatever `python` resolves to.

`--self-test` should: list input/output devices, play 1 s of silence, synthesize and play one sentence, transcribe `voice/tests/hello.wav`, and print timings. Make it the thing you run before every take.

---

## 8. Build order (something demoable inside the first hour)

| Time | Build | Demoable state |
|---|---|---|
| 0:00–0:15 | venv, pip installs, `download_voices`, `speak.py` that reads a text file and plays it | It talks |
| 0:15–0:30 | `audio.py` + `tts.py` with per-sentence streaming; `briefing.py` over a fixture run record | A 60 s briefing, spoken, no gaps |
| 0:30–0:45 | `trigger.py` ClapTrigger + confirmation chime + hotkey | Clap → briefing. **This is the video's core shot** |
| 0:45–1:00 | `main.py` state machine + `bridge.mjs`; Node sends the fixture on trigger | End-to-end without STT |
| 1:00–1:30 | `stt.py`, follow-up capture, `question`→`answer` round trip, spoken answer | Full three-minute demo |
| 1:30–2:00 | Wire the real run record, tune the briefing template, retake timings | Real content |
| 2:00+ | openWakeWord backend, edge-tts, Telegram voice note, barge-in | Polish |

**Acceptance test for hour 1:** clap → first audio out in **under 1.5 s**, measured with a stopwatch on the actual laptop. If it's slower, the TTS model is being reloaded per sentence or the first sentence is too long — fix that before adding features.

---

## 9. Risks that could break the demo, and the fallback for each

| # | Risk | Fallback |
|---|---|---|
| 1 | Windows mic privacy blocks capture (Settings → Privacy → Microphone → "Let desktop apps access") | Check it in setup; `--wav voice/tests/question.wav` plays a pre-recorded question and the demo still lands |
| 2 | Default input device is the wrong one (headset vs array mic) | `--list-devices`, `VOICE_INPUT_DEVICE` env var by name substring; log the chosen device in the `ready` event |
| 3 | PortAudio refuses 16 kHz on the device (some drivers only open 48 kHz) | Catch `PortAudioError`, reopen at 48 kHz, decimate ×3 with `numpy` (`x.reshape(-1,3).mean(axis=1)`) |
| 4 | Windows "Audio enhancements" / AGC squash the clap transient | Calibrate the threshold from 2 s of ambient noise at start; tell the user to disable enhancements; hotkey fallback |
| 5 | Python buffers stdout when piped, so events arrive late or not at all | Spawn with `python -u`; `flush=True` on every write |
| 6 | Whisper tries to download a model mid-demo | Pre-download into `voice/models/whisper` with `download_root` in setup; sidecar fails loudly at start if the model is missing |
| 7 | Piper voice path wrong / file half-downloaded | Verify `.onnx` + `.onnx.json` exist at start; `VOICE_TTS=sapi` fallback |
| 8 | Mic picks up the speaker, so the follow-up captures the briefing | Never listen while speaking; require 300 ms of silence after playback before arming; single follow-up, no barge-in |
| 9 | Node leaves the child running and the next run hits a busy mic | Kill the child on `exit`/`SIGINT`; sidecar exits if stdin closes (`for line in sys.stdin` ends → `sys.exit`) |
| 10 | Briefing text is full of file paths, hashes and backticks and sounds like garbage | `briefing.py` strips markdown, expands or drops paths, spells numbers, caps at 140 words; assert no non-ASCII survives |
| 11 | edge-tts returns 403 / endpoint changes | It's opt-in only; default stays Piper |
| 12 | No ffmpeg for the Telegram ogg | `winget install Gyan.FFmpeg`, or skip Telegram in the demo and play through the speakers |

---

## 10. If only two hours are available

Cut, in this order:

1. **openWakeWord** — clap + hotkey only. (Saves an install, a model download, and the #187 class of bugs.)
2. **The LLM follow-up** — answer two questions from the run record with rules: "what got rejected" → read the rejected list; "what's on my calendar" → read the calendar field. Pre-script the fallback line for anything else.
3. **Telegram delivery** — speak through the speakers only. No ffmpeg, no transcoding, no upload.
4. **edge-tts and Kokoro** — Piper only.
5. **Barge-in and multi-turn** — one question, one answer, done.

What is left is still the whole product story: clap → 60 s briefing in a good voice → one spoken question → a spoken answer. That is the three-minute video.

---

## 11. Sources read for this

- github.com/dscripka/openWakeWord — README (models, thresholds, Windows/onnx note), issue #187
- github.com/SYSTRAN/faster-whisper — README benchmark tables, VAD filter section
- github.com/ggml-org/whisper.cpp — README, release v1.9.6
- github.com/OHF-Voice/piper1-gpl — README, docs/CLI.md, docs/API_PYTHON.md
- pypi.org/pypi/piper-tts/1.9.2/json — file list (win_amd64 wheel present)
- pypi.org/project/{openwakeword,kokoro-onnx,edge-tts,sounddevice}
- github.com/hexgrad/kokoro — README
- github.com/{dh3b/ai-voice-stack, equivocum/openbutler, Shumy52/jarvis, Cjayy77/chuchote, rogeriochaves/bmo} — READMEs
- npmjs.com/package/sherpa-onnx-node and k2-fsa/sherpa-onnx nodejs-addon-examples README (the no-Python alternative)
- k2-fsa.github.io/sherpa/onnx/kws — English KWS model and keywords-file format
