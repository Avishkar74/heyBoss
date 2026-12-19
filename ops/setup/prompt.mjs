// One line from a terminal in raw mode, so that a secret is never echoed.

export class Interrupted extends Error {
  constructor() {
    super("interrupted");
    this.name = "Interrupted";
  }
}

const ESC = "\u001b";
const isEnter = (char) => char === "\r" || char === "\n";

const PASTE_START = "[200~";
const PASTE_END = "[201~";

function withoutLineEnd(text) {
  let end = text.length;
  while (end > 0 && isEnter(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

// Takes one character of a terminal escape sequence (an arrow key, a paste marker), which may arrive over
// several chunks. False when the character is not part of one and has to be handled as typed.
function inEscape(line, char) {
  if (line.escape === null) return false;
  const starting = line.escape === "";
  if (char < " " || (starting && char !== "[" && char !== "O")) {
    line.escape = null;
    return false;
  }
  line.escape += char;
  if (starting || !(char >= "@" && char <= "~")) return true;
  if (line.escape === PASTE_START) line.pasteFrom = line.value.length;
  else if (line.escape === PASTE_END && line.pasteFrom !== null) {
    // A copied line often brings its line break along; it is not part of the value.
    line.value = line.value.slice(0, line.pasteFrom) + withoutLineEnd(line.value.slice(line.pasteFrom));
    line.pasteFrom = null;
  }
  line.escape = null;
  return true;
}

function type(line, char, echo) {
  if (char === "\b" || char === "\u007f") {
    if (line.value === "") return;
    line.value = line.value.slice(0, -1);
    echo("\b \b");
  } else {
    line.value += char;
    echo(char);
  }
}

// Applies one chunk of input to the line so far. Returns { done, value } or { interrupted }.
function consume(line, chunk, echo) {
  for (let i = 0; i < chunk.length; i += 1) {
    const char = chunk[i];
    if (char === "\u0003") return { interrupted: true };
    if (inEscape(line, char)) continue;
    if (char === ESC) line.escape = "";
    else if (char === "\u0004") {
      // End of input only on an empty line, as in a shell; otherwise ignored.
      if (line.value === "") return { interrupted: true };
    } else if (isEnter(char)) {
      // Inside a bracketed paste a line break is part of the pasted text, not the Enter key.
      if (line.pasteFrom !== null) line.value += "\n";
      else {
        // Text after the line end means several lines were pasted: the value keeps them, so it is refused.
        const rest = chunk.slice(i + 1);
        const extra = [...rest].some((c) => !isEnter(c));
        return { done: true, value: extra ? `${line.value}\n${rest}` : line.value };
      }
    } else type(line, char, echo);
  }
  return { done: false };
}

/** Asks one question. With `secret` nothing typed or pasted is written to output. Ctrl-C rejects with Interrupted. */
export async function readLine({ input, output, question, secret = false }) {
  const line = { value: "", escape: null, pasteFrom: null };
  const echo = secret ? () => {} : (text) => output.write(text);
  let detach = () => {};
  try {
    // Raw mode first, so nothing typed early is echoed by the terminal.
    input.setRawMode?.(true);
    output.write(question);
    input.setEncoding?.("utf8");
    return await new Promise((resolve, reject) => {
      const onData = (chunk) => {
        try {
          const outcome = consume(line, String(chunk), echo);
          if (outcome.interrupted) reject(new Interrupted());
          else if (outcome.done) resolve(outcome.value);
          else return;
        } catch (error) {
          reject(error);
        }
        detach();
      };
      const onEnd = () => reject(new Interrupted());
      detach = () => {
        input.off("data", onData);
        input.off("end", onEnd);
      };
      input.on("data", onData);
      input.on("end", onEnd);
      input.resume?.();
    });
  } finally {
    detach();
    input.setRawMode?.(false);
    input.pause?.();
    output.write("\n");
  }
}
