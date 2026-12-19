// The attestation chain check, shared by the page (classic script, file://) and node (tests, generator).
// canonical() copies ops/harness/util.mjs and verifyChain() follows ops/harness/attest.mjs: entry hash is
// SHA-256 of canonical(entry without "hash"), prev is the previous entry's hash, GENESIS is 64 zeros.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NightshiftChain = factory();
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";

  const GENESIS = "0".repeat(64);
  const HEX64 = /^[0-9a-f]{64}$/;

  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  // UTF-8 bytes; a lone surrogate becomes U+FFFD, as node's hash.update(string) does.
  function utf8(text) {
    const bytes = [];
    for (const char of String(text)) {
      let code = char.codePointAt(0);
      if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
      else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
    return bytes;
  }

  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  function compress(state, view, offset, w) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i += 1) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((value, i) => {
      state[i] = (state[i] + value) >>> 0;
    });
  }

  function sha256(text) {
    const bytes = utf8(text);
    const total = Math.ceil((bytes.length + 9) / 64) * 64;
    const data = new Uint8Array(total);
    data.set(bytes);
    data[bytes.length] = 0x80;
    const view = new DataView(data.buffer);
    view.setUint32(total - 8, Math.floor(bytes.length / 0x20000000));
    view.setUint32(total - 4, (bytes.length * 8) >>> 0);
    const state = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const w = new Array(64);
    for (let offset = 0; offset < total; offset += 64) compress(state, view, offset, w);
    return state.map((value) => value.toString(16).padStart(8, "0")).join("");
  }

  function compareCodeUnits(a, b) {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }

  function canonical(value) {
    if (Array.isArray(value)) {
      return `[${value.map((item) => (item === undefined ? "null" : canonical(item))).join(",")}]`;
    }
    if (value !== null && typeof value === "object") {
      const keys = Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort(compareCodeUnits);
      return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
    }
    return JSON.stringify(value);
  }

  function entryHash(entry) {
    const content = { ...entry };
    delete content.hash;
    return sha256(canonical(content));
  }

  const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const isHash = (value) => typeof value === "string" && HEX64.test(value);

  // Why entry i is not the next link after head; "" when it is.
  function entryProblem(entry, i, head, seen) {
    if (!isPlainObject(entry)) return "not an object";
    if (typeof entry.seq !== "number" || !Number.isInteger(entry.seq)) return "seq is missing or not a number";
    if (!isHash(entry.prev)) return "prev is missing or not a 64-hex hash";
    if (!isHash(entry.hash)) return "hash is missing or not a 64-hex hash";
    if (entry.seq !== i) return `bad seq ${entry.seq}, expected ${i}`;
    if (entry.prev !== head) return "prev does not match the entry before it";
    if (entryHash(entry) !== entry.hash) return "content does not match its hash";
    if (entry.runId !== undefined && entry.runId !== null) {
      const key = canonical(entry.runId);
      if (seen.has(key)) return `duplicate runId ${key}`;
      seen.add(key);
    }
    return "";
  }

  // The whole chain from GENESIS. anchor is the optional { length, head } from the .head file.
  function verifyChain(entries, anchor) {
    let head = GENESIS;
    const count = entries.length;
    const broken = (brokenAt, reason) => ({ ok: false, count, brokenAt, reason, head });
    const seen = new Set();
    for (let i = 0; i < count; i += 1) {
      const reason = entryProblem(entries[i], i, head, seen);
      if (reason) return broken(i, reason);
      head = entries[i].hash;
    }
    if (anchor) {
      if (count < anchor.length) return broken(count, `log has ${count} entries, anchor records ${anchor.length}`);
      if (entries[anchor.length - 1].hash !== anchor.head) {
        return broken(anchor.length - 1, `entry ${anchor.length - 1} does not match the anchored head`);
      }
    }
    return { ok: true, count, brokenAt: -1, reason: "", head };
  }

  function breakSentence(k, reason) {
    if (reason === "content does not match its hash") {
      return `Record ${k}'s content no longer matches its own fingerprint, so it was edited after it was written.`;
    }
    if (reason.startsWith("prev ") || reason.startsWith("bad seq")) {
      return `Record ${k} does not follow the record before it: one was edited, removed, added or moved. This page cannot tell which.`;
    }
    return `The check stopped at record ${k}: ${reason}.`;
  }

  // The words for a broken chain, used by the generator and by the page.
  function describeBreak(result) {
    const k = result.brokenAt;
    const before = k > 0 ? `Records 0 to ${k - 1} verify.` : "No record before it verifies.";
    const after = Math.max(result.count - k - 1, 0);
    return {
      chip: `Chain broken at record ${k}`,
      heading: `The chain broke at record ${k}.`,
      body: `${before} ${breakSentence(k, result.reason)} Records after the break: ${after}. They cannot be trusted, and are marked unverified.`,
      warning: `Do not act on anything from record ${k} on until the run is reproduced.`,
      verdict: "This record does not verify. Do not trust it until the break is explained.",
    };
  }

  return { GENESIS, sha256, canonical, entryHash, verifyChain, describeBreak };
});
