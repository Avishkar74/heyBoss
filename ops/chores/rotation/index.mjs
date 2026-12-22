// One chore that takes the others in turn, a different one each cycle. It is given chores that are already
// built, so it never imports the registry. Every verdict is still the chosen chore's own.
import fs from "node:fs";
import path from "node:path";

const AWAITING = "already accepted in an earlier run, awaiting review";

function readIndex(file) {
  try {
    const { index } = JSON.parse(fs.readFileSync(file, "utf8"));
    return Number.isSafeInteger(index) && index >= 0 ? index : 0;
  } catch {
    return 0; // No state yet, or unreadable: start from the first chore.
  }
}

// Keys any chore has had accepted. Triage remembers outcomes by chore name, so a change accepted when a chore
// ran on its own would otherwise be built again here. The log is only read.
function acceptedKeys(repo) {
  let text;
  try {
    text = fs.readFileSync(path.join(repo, "runs", "attestations.jsonl"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return new Set();
    throw error;
  }
  const entries = text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return new Set(entries.filter((e) => e.decision === "accept").map((e) => e.candidate?.key));
}

export function createRotationChore({ chores, order, stateFile = path.join(".nightshift", "rotation.json") }) {
  if (!Array.isArray(order) || order.length === 0 || order.some((name) => !chores?.[name])) {
    throw new TypeError("order must name chores that were given");
  }

  // The chosen chore and its candidate as that chore made it.
  function own(candidate) {
    const { rotation, ...data } = candidate.data;
    const inner = { ...candidate, title: rotation.title, data: rotation.hadData ? data : undefined };
    return { chore: chores[rotation.chore], candidate: inner };
  }
  const ask = (method, candidate) => {
    const inner = own(candidate);
    return inner.chore[method]?.(inner.candidate);
  };

  return {
    name: "night-shift",
    description: `Run one chore each cycle, in turn: ${order.join(", ")}.`,

    async detect(ctx) {
      const file = path.resolve(ctx.repo, stateFile);
      const index = readIndex(file) % order.length;
      const name = order[index];
      const next = order[(index + 1) % order.length];
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ index: (index + 1) % order.length })}\n`);
      ctx.note(`night-shift ran ${name} this cycle; ${next} comes next`);

      const found = await chores[name].detect(ctx);
      const accepted = acceptedKeys(ctx.repo);
      return found.map((c) => ({
        ...c,
        title: `${name}: ${c.title}`,
        data: { ...c.data, rotation: { chore: name, title: c.title, hadData: c.data !== undefined } },
        ...(c.hold === undefined && accepted.has(c.key) ? { hold: AWAITING } : {}),
      }));
    },

    prompt: (candidate) => ask("prompt", candidate),
    allowedPaths: (candidate) => ask("allowedPaths", candidate),
    unprotect: (candidate) => ask("unprotect", candidate) ?? [],
    baseRef: (candidate) => ask("baseRef", candidate),

    async check(ctx) {
      const inner = own(ctx.candidate);
      return inner.chore.check({ ...ctx, candidate: inner.candidate });
    },

    async finalize(ctx) {
      const inner = own(ctx.candidate);
      return (await inner.chore.finalize?.({ ...ctx, candidate: inner.candidate })) ?? { ok: true };
    },

    async publish(ctx) {
      const inner = own(ctx.candidate);
      if (typeof inner.chore.publish !== "function") {
        return { ok: true, detail: `${inner.chore.name} has nothing to publish beyond its branch` };
      }
      return inner.chore.publish({ ...ctx, candidate: inner.candidate });
    },
  };
}
