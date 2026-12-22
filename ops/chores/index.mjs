// The registry: no other file lists chores. Adding a chore is one import and one line here.
import { createDependencyChore } from "./dependency-watch/index.mjs";
import { createDocsDriftChore } from "./docs-drift/index.mjs";
import { createFlakyHunterChore } from "./flaky-hunter/index.mjs";
import { createPrBabysitterChore } from "./pr-babysitter/index.mjs";
import { createRotationChore } from "./rotation/index.mjs";

const single = {
  "dependency-watch": () => createDependencyChore({ minAgeDays: 7 }),
  "docs-drift": () => createDocsDriftChore(),
  "flaky-hunter": () => createFlakyHunterChore(),
  "pr-babysitter": () => createPrBabysitterChore(),
};

export const chores = {
  ...single,
  "night-shift": () =>
    createRotationChore({
      chores: Object.fromEntries(Object.entries(single).map(([name, build]) => [name, build()])),
      order: ["dependency-watch", "docs-drift", "flaky-hunter", "pr-babysitter"],
    }),
};
