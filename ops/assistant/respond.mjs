// The shared answering path: a question and the briefing in, a reply out. The Telegram listener and any
// other front end call this, so every one of them answers the same way. Commands and message kinds stay
// with the transport. Every message goes to the model, with the report and the conversation so far: there are no
// canned answers. A reply about the run that says something the report does not is never shown.
import { unavailableLine } from "../report/briefing.mjs";
import { renderOvernightText } from "../report/morning.mjs";
import { reportFacts } from "./answers.mjs";
import { askModel, checkChat, checkGrounding, deniesAccess, mentionsRun, straight } from "./model-answer.mjs";
import { badCount } from "./reading.mjs";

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
// Said when there is no answer to show: what happened, and nothing about the run.
export const NO_KEY = "I cannot answer yet: no Gemini key is set up on this machine.";
export const NO_MODEL = "I could not reach Gemini just now. Please ask again in a moment.";
export const NO_ANSWER = "I could not give an answer that matches the report. Please ask it another way.";

// What the model is told when its reply failed the check, so that it can try once more.
const CORRECTIONS = {
  length: "Your last reply was too long. Answer in at most 3 short sentences.",
  tone: "Your last reply used praise or a symbol that is not allowed. Use neutral words and plain ASCII text.",
  commit: "Your last reply named a commit that is not in the REPORT. Leave commits out unless you copy them exactly.",
  name: "Your last reply had a file name, or a word with a slash or an inner dot, that is not in the REPORT. Leave it out.",
  access: "Your last reply said that you cannot see their mail or calendar. You can: answer from the MAIL AND CALENDAR section.",
  run: "They asked about their own work. Your last reply brought in the agent's run: answer from the YESTERDAY section only.",
  number: "Your last reply had a number that is not in the REPORT. Use only numbers copied from it, and do not repeat a wrong number the developer gave.",
};

// Model names already logged, for callers that pass no set of their own.
const sharedLogged = new Set();

const DAY_SECTIONS = [
  ["yourDay", "Calendar, the next 24 hours:"],
  ["whileYouSlept", "Mail that arrived while they slept:"],
  ["highlights", "Highlighted mail, as sender: subject:"],
];

/** The briefing's mail and calendar lines as the model is told them, and which of the two were read. */
export function dayFacts(briefing) {
  const sections = Array.isArray(briefing?.sections) ? briefing.sections : [];
  const linesOf = (id) => sections.find((section) => section.id === id)?.lines ?? [];
  const read = [["mail", "whileYouSlept"], ["calendar", "yourDay"]].filter(([, id]) => linesOf(id).length > 0).map(([kind]) => kind);
  const out = [];
  for (const [id, heading] of DAY_SECTIONS) {
    const lines = linesOf(id).map((line) => `- ${line.text}`);
    if (id === "highlights" && lines.length === 0 && read.includes("mail")) lines.push("- There are no highlights.");
    if (lines.length > 0) out.push(heading, ...lines);
  }
  for (const entry of unreadIn(briefing)) if (entry.kind !== "repo") out.push(unavailableLine(entry));
  return { text: straight(out.join("\n")), read };
}

const unreadIn = (briefing) => (Array.isArray(briefing?.unavailable) ? briefing.unavailable : []);

/** The briefing's Yesterday section as the model is told it, with the `reading` the page shows beside it, or "". */
export function workFacts(briefing, reading) {
  const section = (Array.isArray(briefing?.sections) ? briefing.sections : []).find(({ id }) => id === "yesterday");
  const out = (section?.lines ?? []).map(({ text, source }) => `- ${text}${source?.kind === "commit" ? ` (commit ${source.ref})` : ""}`);
  if (out.length > 0 && typeof reading === "string" && reading !== "") out.push("A reading of these commits, an interpretation and not a record:", reading);
  for (const entry of unreadIn(briefing)) if (entry.kind === "repo") out.push(unavailableLine(entry));
  return straight(out.join("\n"));
}

// The numbers a count may be: those of the section's totals. A commit's own line does not give any, because a digit
// of its id, time or subject says nothing about how many there are.
const totalsIn = (work) => new Set((work.replace(/^- \d\d:\d\d .*$/gm, "").replace(/\(commit \w+\)/g, "").match(/\d+/g) ?? []).map(Number));

// The section a reply is held to, as its correction names it.
function sourceOf({ own, run, day }) {
  if (own && !run) return day ? "in the YESTERDAY or the MAIL AND CALENDAR section" : "in the YESTERDAY section";
  if (own) return "in the REPORT or the YESTERDAY section";
  return day ? "in the REPORT or the MAIL AND CALENDAR section" : "in the REPORT";
}

/**
 * Answers one trimmed message. `history` is the conversation before it, as { question, answer } turns. Returns { topic, text, model } with model "answered", "absent",
 * "failed" or "discarded", and modelReason, modelName and modelTried when they apply.
 * `briefing` is the one the page shows; without it the model is told nothing about mail, calendar or yesterday's commits.
 * `reading` is the page's reading of those commits, when it has one.
 * `night` says which night the reader has on the page, when they picked one: "last night" then means that one.
 * `logged` is the set of model names whose "model <name>" line was already logged; pass one per front end.
 */
export async function respond({ text, report, night, briefing, reading, history = [], env, fetch, timeoutMs, log = () => {}, clean = (value) => value, logged = sharedLogged }) {
  // The facts come first: the report's own closing note has to stay the last paragraph.
  const onScreen = night ? `${night} When the developer says last night, tonight or the run, they mean this night. Name it by its date.\n\n` : "";
  const reportText = `${onScreen}${reportFacts(report)}\n\n${renderOvernightText(report)}`;
  const day = dayFacts(briefing);
  const work = workFacts(briefing, reading);
  const ask = (correction) => askModel({ question: text, reportText, dayText: day.text, workText: work, correction, history, env, fetch, timeoutMs, log: (line) => log(clean(line)) });
  const check = (given) => {
    if (deniesAccess(given.text, day.read)) return { ok: false, reason: "access" };
    if (given.own) {
      if (!given.run && mentionsRun(given.text, work)) return { ok: false, reason: "run" };
      if (!given.run && badCount(given.text, totalsIn(work))) return { ok: false, reason: "number" };
      // Their own work is held to git's facts, not to the numbers of the run.
      return checkGrounding(given.text, given.run ? reportText : "", given.day ? `${day.text}\n${work}` : work);
    }
    return given.chat ? checkChat(given.text) : checkGrounding(given.text, reportText, given.day ? day.text : "");
  };
  let answer = await ask("");
  let grounding = answer.status === "ok" ? check(answer) : null;
  if (grounding?.ok === false) {
    log(`assistant: model reply refused (${grounding.reason}), asked once more`);
    const second = await ask(CORRECTIONS[grounding.reason].replace("in the REPORT", sourceOf(answer)));
    if (second.status === "ok") {
      answer = second;
      grounding = check(answer);
    }
  }
  if (answer.status === "absent") return { topic: "unknown", text: NO_KEY, model: "absent" };
  const named = answer.model === undefined ? {} : { modelName: clean(answer.model) };
  if (answer.tried?.length > 1) named.modelTried = answer.tried.map(clean);
  if (answer.status === "failed") {
    if (answer.tried) log(`assistant: model failed after ${answer.tried.length} attempts (${answer.reason})`);
    return { topic: "unknown", text: NO_MODEL, model: "failed", modelReason: answer.reason, ...named };
  }
  if (!logged.has(named.modelName)) {
    log(`assistant: model ${named.modelName}`);
    logged.add(named.modelName);
  }
  if (!grounding.ok) return { topic: "unknown", text: NO_ANSWER, model: "discarded", modelReason: grounding.reason, ...named };
  return { topic: "model", text: answer.text, model: "answered", ...named };
}
