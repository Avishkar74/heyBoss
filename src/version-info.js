const semver = require("semver");

/** Compare two version strings. Returns "major" | "minor" | "patch" | "none" for how `to` differs from `from`. */
function bumpKind(from, to) {
  if (!semver.valid(from) || !semver.valid(to)) throw new Error("invalid version");
  if (semver.eq(from, to)) return "none";
  return semver.diff(from, to);
}

/** True when `version` satisfies `range`. */
function isCompatible(version, range) {
  return semver.satisfies(version, range);
}

module.exports = { bumpKind, isCompatible };
