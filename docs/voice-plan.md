# Voice plan (2026-12-18)

> **Provenance.** This is NOT a verbatim copy. It is a restructured version, written by Claude, of the plan text the user relayed in the conversation. Every section of that text is present, but wording and layout were changed and a "Not part of this work" section was added. If a longer original exists, it replaces this file.

Build to this plan; do not improvise a stack. The voice layer is ears and mouth only. The brain stays in the harness that already writes the run record.

## Recommendation

A Python sidecar in `voice/`, spawned by the Node project, talking JSON lines over stdio.

| Piece | Choice |
|---|---|
| Trigger | Double-clap detector (~60 lines, no model) for the demo; openWakeWord "hey jarvis" behind a flag; ctrl+alt+j hotkey as the never-fails fallback |
| STT | faster-whisper 1.2.1, base.en, compute_type int8, warm-loaded at start |
| TTS | Piper 1.9.2, voice en_US-lessac-medium, synthesised sentence by sentence and played as it goes |
| Voice upgrade | edge-tts 7.4.2 behind `VOICE_TTS=edge` (better voice, needs internet) |
| Fallback | Windows SAPI via PowerShell, zero install |
| Answer | stays in Node; the run record is already there, no second brain |

Verified facts: Piper ships a prebuilt Windows wheel with the speech engine embedded (one pip command plus a voice download, no compiler). openWakeWord needs .onnx models on Windows and 16 kHz mono int16 frames of exactly 1280 samples, which is why it is behind a flag. Use Python 3.11 or 3.12 for the venv, not 3.13 (ctranslate2 has lagged).

## File layout

- `voice/main.py` state machine and JSON-lines protocol on stdio (IDLE, BRIEFING, FOLLOWUP, ANSWER)
- `voice/audio.py` sounddevice in and out, 16 kHz mono int16, ring buffer, device pick, RMS calibration
- `voice/trigger.py` TriggerBackend with ClapTrigger, WakeWordTrigger, HotkeyTrigger
- `voice/stt.py` warm-loaded faster-whisper, endpointed capture (energy VAD, 800 ms silence)
- `voice/tts.py` PiperStream (per-sentence synth then play), EdgeTts, Sapi
- `voice/briefing.py` run record JSON to spoken script; template only, no LLM, 140 words max
- `voice/protocol.md` the contract
- `voice/requirements.txt` pinned; `voice/models` git-ignored, fetched by setup
- `src/voice/bridge.mjs` Node side; `scripts/setup.ps1` idempotent venv, pip and model downloads

## Protocol (one JSON object per line, both directions)

Node to Python: `{"cmd":"briefing","id":"run-123","text":"...","listen":true}`, `{"cmd":"answer","id":"run-123","text":"..."}`, `{"cmd":"speak","text":"..."}`, `{"cmd":"stop"}`.
Python to Node: `{"ev":"ready","input":"...","output":"..."}`, `{"ev":"trigger","kind":"clap","score":0.87}`, `{"ev":"speaking","id":"run-123"}`, `{"ev":"question","id":"run-123","text":"what got rejected"}`, `{"ev":"done","id":"run-123"}`, `{"ev":"error","where":"stt","message":"..."}`.
Node owns the answer. The sidecar never invents content; if an answer never arrives it says "I don't have that" and stops.

## Build order (demoable inside the first hour)

1. 0-15: venv, pip installs, voice download, a `speak.py` that reads a text file and plays it.
2. 15-30: audio and tts with per-sentence streaming, plus briefing over a fixture run record: a 60 s briefing with no gaps.
3. 30-45: ClapTrigger, confirmation chime, hotkey (the video's core shot).
4. 45-60: main state machine and bridge; Node sends the fixture on trigger, end to end without STT.
5. 60-90: stt, follow-up capture, question to answer round trip, spoken answer.
6. 90-120: wire the real run record, tune the template, retake timings.
7. After 120: openWakeWord, edge-tts, Telegram voice note, barge-in.

Acceptance test at the hour mark: clap to first audio in under 1.5 seconds, measured on the actual laptop. If slower, the TTS model is being reloaded per sentence or the first sentence is too long; fix before adding features.

## Risks and their named fallbacks (implement them)

- Mic privacy blocking capture: `--wav` with a pre-recorded question so the demo still lands.
- Wrong default input device: `VOICE_INPUT_DEVICE` by name substring; log the chosen device in the ready event.
- PortAudio refusing 16 kHz: reopen at 48 kHz and decimate by three with numpy.
- Audio enhancements squashing the clap: calibrate the threshold from 2 s of ambient noise; keep the hotkey.
- Python buffering stdout when piped: spawn with `python -u`, flush every write.
- Whisper downloading mid-demo: pre-download into `voice/models/whisper`, fail loudly if missing.
- Piper voice path wrong: verify the .onnx and .onnx.json at start, fall back to `VOICE_TTS=sapi`.
- Mic picking up the speaker: never listen while speaking; require 300 ms of silence after playback before arming.
- Left-behind child process holding the mic: kill on exit and SIGINT; exit the sidecar when stdin closes.
- Briefing text full of paths and hashes: strip markdown, spell numbers, cap at 140 words, assert no non-ASCII survives.

## If the clock runs out (two-hour cut, in this order)

Drop openWakeWord (clap and hotkey only); drop the LLM follow-up and answer two questions from the run record with rules, pre-scripting the fallback line; drop Telegram delivery and speak through the speakers; drop edge-tts and Kokoro; drop barge-in and multi-turn to one question and one answer.

## Constraints for judging

1. The spoken briefing is generated from the run record and shortened for speech: one version of the truth, no second place for a claim to drift. A night with three rejections is described as three rejections.
2. Every risky piece gets its named fallback implemented, not hoped for.
3. Nothing in the voice layer may soften the honesty: if the gate rejected something, the briefing says so out loud.

## Not part of this work

A setup wizard so another user can connect their own Slack, Discord, Telegram, Gmail and Calendar. Not started; waits for the user's word.
