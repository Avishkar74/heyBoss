// Why a check failed, read from its job's steps and log and from nothing else. Three answers:
//   code      named tests of the project failed
//   workflow  the check could not do its work because the workflow itself is broken
//   unknown   anything else, with the reason it could not be told
// The rules are few on purpose. What they do not recognise is "unknown", never a guess.
const STAMP = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
const COLOUR = new RegExp(String.raw`${String.fromCodePoint(27)}\[[\d;]*m`, "g");
const FAILED = new Set(["failure", "timed_out"]);
// Where node's test runner says a failed test is: "test at test/a.test.js:12:1".
// Only a plain relative path is taken, because it becomes an argument of a command.
const TEST_AT = /^test at ([\w.][\w./\\-]{0,299}):\d+:\d+$/;
const FAILED_TEST = /^\u2716 (.{1,300})$/;
const MAX_EVIDENCE = 4000;

const WORKFLOW_FAULTS = [
  /unable to resolve action/i,
  /can't find '?action\.ya?ml/i,
  /unable to find version/i,
  /invalid workflow file/i,
  /missing script:/i,
  /: command not found$/i,
  /this request has been automatically failed because it uses a deprecated version/i,
];

export const cleanLog = (text) => String(text ?? "").split(/\r?\n/).map((line) => line.replace(STAMP, "").replace(COLOUR, "").trimEnd());

export function diagnose({ steps, log }) {
  const lines = cleanLog(log);
  const failed = (Array.isArray(steps) ? steps : []).filter((step) => FAILED.has(step?.conclusion)).map((step) => String(step.name));
  const where = failed.length > 0 ? `step "${failed.join('", "')}"` : "no step";

  // The runner's closing list names each failed test once, with its place; the lines above it are the same tests.
  const from = lines.findIndex((line) => /^\u2716 failing tests:$/.test(line));
  if (from !== -1) {
    const closing = lines.slice(from + 1);
    const end = closing.findIndex((line) => line.startsWith("##["));
    const told = end === -1 ? closing : closing.slice(0, end);
    const files = [...new Set(told.map((line) => TEST_AT.exec(line.trim())?.[1]).filter(Boolean).map((file) => file.replaceAll("\\", "/")))];
    const tests = told.map((line) => FAILED_TEST.exec(line)?.[1]).filter(Boolean).map((name) => name.replace(/ \([\d.]+ms\)$/, ""));
    if (files.length > 0) return { kind: "code", files, tests, evidence: told.join("\n").trim().slice(0, MAX_EVIDENCE), why: `${where} failed on ${tests.length} test(s) in ${files.join(", ")}` };
  }

  const fault = lines.map((line) => line.trim()).find((line) => WORKFLOW_FAULTS.some((pattern) => pattern.test(line)));
  if (fault) return { kind: "workflow", why: `${where} failed because the workflow itself is broken: ${fault.replace(/^##\[error\]/, "").slice(0, 200)}` };

  const last = lines.map((line) => line.trim()).findLast((line) => line.startsWith("##[error]"));
  return { kind: "unknown", why: `${where} failed and its log names no failing test${last ? `; it ends with: ${last.slice("##[error]".length).slice(0, 200)}` : ""}` };
}
