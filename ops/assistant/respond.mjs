// The shared answering path: a question and the briefing in, a reply out. The Telegram listener and any
// other front end call this, so every one of them answers the same way. Commands and message kinds stay
// with the transport. A question no topic matches may go to a model, with the briefing as its only context.
import { renderOvernightText } from "../report/morning.mjs";
import { answerQuestion, topicOf } from "./answers.mjs";
import { askModel, checkGrounding } from "./model-answer.mjs";

export const HELP_TEXT = [
  "You can ask me about the last report:",
  "- what happened? (or hi, status, summary) for the whole briefing",
  "- what was rejected?",
  "- why was it rejected?",
  "- what needs a human?",
  "- what went wrong?",
  "- what changed?",
  "- is the integrity chain verified?",
  "/report sends the whole report. /help shows this list.",
].join("\n");
export const NOT_FOLLOWED = "I did not follow that. ";

// Model names already logged, for callers that pass no set of their own.
const sharedLogged = new Set();

/**
 * Answers one trimmed question from the report. Returns { topic, text } and, for a question the model was
 * offered, model ("answered", "absent", "failed" or "discarded") with modelReason, modelName and modelTried.
 * `logged` is the set of model names whose "model <name>" line was already logged; pass one per front end.
 */
export async function respond({ text, report, env, fetch, timeoutMs, log = () => {}, clean = (value) => value, logged = sharedLogged }) {
  const topic = topicOf(text);
  if (topic !== null) return { topic, text: answerQuestion(text, report) };
  return modelAnswer({ question: text, report, env, fetch, timeoutMs, log, clean, logged });
}

// The model's reply when it is grounded in the briefing, otherwise the help list.
async function modelAnswer({ question, report, env, fetch, timeoutMs, log, clean, logged }) {
  const reportText = renderOvernightText(report);
  const answer = await askModel({ question, reportText, env, fetch, timeoutMs, log: (line) => log(clean(line)) });
  const help = { topic: "unknown", text: `${NOT_FOLLOWED}${HELP_TEXT}` };
  if (answer.status === "absent") return { ...help, model: "absent" };
  const named = answer.model === undefined ? {} : { modelName: clean(answer.model) };
  if (answer.tried?.length > 1) named.modelTried = answer.tried.map(clean);
  if (answer.status === "failed") {
    if (answer.tried) log(`assistant: model failed after ${answer.tried.length} attempts (${answer.reason})`);
    return { ...help, model: "failed", modelReason: answer.reason, ...named };
  }
  if (!logged.has(named.modelName)) {
    log(`assistant: model ${named.modelName}`);
    logged.add(named.modelName);
  }
  const grounding = checkGrounding(answer.text, reportText);
  if (!grounding.ok) return { ...help, model: "discarded", modelReason: grounding.reason, ...named };
  return { topic: "model", text: answer.text, model: "answered", ...named };
}
