# Voice sidecar protocol

The voice layer is ears and mouth only. Node (`src/voice/bridge.mjs`) spawns the
Python sidecar and talks to it in JSON lines over stdio: one JSON object per line,
in both directions.

## Commands (Node to Python)

```jsonc
{"cmd":"briefing","id":"run-123","text":"Good morning. Overnight...","listen":true}
{"cmd":"answer","id":"run-123","text":"Two attempts were rejected..."}
{"cmd":"speak","text":"Anything else?"}
{"cmd":"stop"}
```

## Events (Python to Node)

```jsonc
{"ev":"ready","input":"Microphone Array (Realtek)","output":"Speakers (Realtek)","tts":"piper","trigger":"hotkey","ambient":null,"threshold":null}
{"ev":"degraded","where":"mic","reason":"...","fallback":"hotkey"}   // where: mic, trigger, stt, tts
{"ev":"trigger","kind":"clap","score":0.87}
{"ev":"speaking","id":"run-123"}
{"ev":"question","id":"run-123","text":"what got rejected"}
{"ev":"done","id":"run-123"}
{"ev":"error","where":"stt","message":"..."}
```

## State machine

`IDLE -> BRIEFING -> FOLLOWUP -> ANSWER`

| State | What happens |
|---|---|
| IDLE | Waiting for a trigger or a command. |
| BRIEFING | Speaking the text of a `briefing` command. |
| FOLLOWUP | With `listen: true`, capturing one question and sending it as `question`. |
| ANSWER | Waiting for `answer`, speaking it, then sending `done`. |

`done` ends the exchange and the machine returns to IDLE. `stop` ends what is
being spoken or captured.

## Who owns what

- Node owns the answer text and the record.
- The sidecar never invents content. It speaks only text it was sent, with one
  exception: if an `answer` never arrives, it says "I don't have that" and stops.

## Spawn rules

- Spawn with `python -u`.
- Flush every write (`flush=True`); buffered pipes deliver events late or never.
- The sidecar exits when stdin closes.
- Node kills the child on `exit` and `SIGINT`, so a later run does not find the mic busy.

## Environment variables

| Variable | Values |
|---|---|
| `VOICE_TTS` | `piper`, `edge`, `sapi` |
| `VOICE_INPUT_DEVICE` | input device, matched by name substring |
| `VOICE_TRIGGER` | `hotkey` (default); `clap`, `wakeword` (experimental, need the opt-in) |
| `VOICE_EXPERIMENTAL_AUDIO_TRIGGER` | `1` allows `clap` and `wakeword`, as does `--experimental-audio-trigger` |

## Triggers

The default is the hotkey (Ctrl+Alt+J); if it cannot be registered the sidecar takes
commands only. The clap and wake-word triggers are parked. Asked for without the opt-in,
they are refused with a `degraded` event and the hotkey is used.
