// One line from a terminal in raw mode, so that a secret is never echoed.

export class Interrupted extends Error {
  constructor() {
    super("interrupted");
    this.name = "Interrupted";
  }
}

const ESC = "\u001b";
const isEnter = (char) => char === "\r" || char === "\n";

// The index just past the terminal escape sequence (an arrow key, a paste marker) that starts at `at`.
function afterEscape(text, at) {
  if (text[at + 1] !== "[" && text[at + 1] !== "O") return at + 1;
  let end = at + 2;
  while (end < text.length && !(text[end] >= "@" && text[end] <= "~")) end += 1;
  return end + 1;
}

// Applies one chunk of input to the line so far. Returns { done, value } or { interrupted }.
function consume(line, chunk, echo) {
  let i = 0;
  while (i < chunk.length) {
    const char = chunk[i];
    if (char === "\u0003" || char === "\u0004") return { interrupted: true };
    if (isEnter(char)) {
      // Text after the line end means several lines were pasted: the value keeps them, so it is refused.
      const rest = chunk.slice(i + 1);
      const extra = [...rest].some((c) => !isEnter(c));
      return { done: true, value: extra ? `${line.value}\n${rest}` : line.value };
    }
    if (char === ESC) {
      i = afterEscape(chunk, i);
      continue;
    }
    if (char === "\b" || char === "\u007f") {
      if (line.value !== "") {
        line.value = line.value.slice(0, -1);
        echo("\b \b");
      }
    } else {
      line.value += char;
      echo(char);
    }
    i += 1;
  }
  return { done: false };
}

/** Asks one question. With `secret` nothing typed or pasted is written to output. Ctrl-C rejects with Interrupted. */
export function readLine({ input, output, question, secret = false }) {
  return new Promise((resolve, reject) => {
    const line = { value: "" };
    const echo = secret ? () => {} : (text) => output.write(text);
    const finish = (settle, result) => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.setRawMode?.(false);
      input.pause?.();
      output.write("\n");
      settle(result);
    };
    const onData = (chunk) => {
      const outcome = consume(line, String(chunk), echo);
      if (outcome.interrupted) finish(reject, new Interrupted());
      else if (outcome.done) finish(resolve, outcome.value);
    };
    const onEnd = () => finish(reject, new Interrupted());
    // Raw mode first, so nothing typed early is echoed by the terminal.
    input.setRawMode?.(true);
    output.write(question);
    input.setEncoding?.("utf8");
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume?.();
  });
}
