// The only place that lists chores. Adding one is one import and one line here.
import { createDependencyChore } from "./dependency-watch/index.mjs";

export const chores = {
  "dependency-watch": () => createDependencyChore({ minAgeDays: 7 })
};
