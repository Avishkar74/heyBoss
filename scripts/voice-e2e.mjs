// End-to-end proof of the Node-to-Python seam with no microphone and no speakers: the real bridge
// against the real sidecar, fed synthetic audio from a file. Run by hand after scripts/setup.ps1:
//
//   node scripts/voice-e2e.mjs
//
// Not part of npm test: CI has no venv, models or audio stack. It runs the bridge in this process,
// with the same arguments as
//   node src/voice/bridge.mjs --report voice/tests/report.fixture.json
//     --wav voice/tests/wake_and_ask.wav --null-sink
// because the question's text is only in the returned summary; the bridge never logs it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, runVoice } from "../src/voice/bridge.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPORT = path.join(ROOT, "voice", "tests", "report.fixture.json");
const WAV = path.join(ROOT, "voice", "tests", "wake_and_ask.wav");
const LIMIT_MS = 120_000;

function finish(reason) {
  process.stdout.write(reason ? `voice-e2e: FAIL ${reason}\n` : "voice-e2e: PASS\n");
  process.exitCode = reason ? 1 : 0;
}

// Why the exchange does not prove the seam, or null. Never quotes what was said.
function failure({ events, degraded, questions, answers }) {
  const seen = (name) => events.some((event) => event.ev === name);
  const error = events.find((event) => event.ev === "error");
  const lost = degraded.map((event) => event.where).join(", ");
  const note = lost ? ` (degraded: ${lost})` : "";
  if (error) return `the sidecar reported an error in ${error.where}${note}`;
  if (!seen("trigger")) return `no trigger event${note}`;
  if (!questions.length) return `no question event${note}`;
  if (!/reject/i.test(questions[0])) return `the question heard does not contain "reject"${note}`;
  if (!answers.length) return `no answer was sent${note}`;
  if (!seen("done")) return `no done event${note}`;
  return null;
}

async function main() {
  if (!fs.existsSync(WAV)) {
    finish("voice/tests/wake_and_ask.wav is missing: run python -m voice.tools.make_wake_and_ask in voice/.venv");
    return;
  }
  // The fixture is a clap, whatever VOICE_TRIGGER says in this shell. The clap trigger is
  // parked, so this check opts in explicitly; the sidecar inherits both variables.
  process.env.VOICE_TRIGGER = "clap";
  process.env.VOICE_EXPERIMENTAL_AUDIO_TRIGGER = "1";
  const options = parseArgs(["--report", REPORT, "--wav", WAV, "--null-sink"]);
  // exit() runs the bridge's exit handler, which kills the sidecar.
  const limit = setTimeout(() => {
    finish(`not done within ${LIMIT_MS / 1000} s`);
    process.exit(1);
  }, LIMIT_MS);
  try {
    // Only the verdict goes to stdout; the bridge's own notices go to stderr.
    finish(failure(await runVoice({ ...options, stdout: process.stderr })));
  } catch (error) {
    finish(String(error.message).replace(/\s+/g, " ").slice(0, 200));
  } finally {
    clearTimeout(limit);
  }
}

await main();
