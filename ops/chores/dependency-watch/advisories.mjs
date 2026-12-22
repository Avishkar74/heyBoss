// Which known vulnerabilities apply to one published version of a package, asked of OSV.dev.
//
// Why OSV and not `npm audit`: OSV answers per package and version, with no lockfile, no account and no token. Its
// answer carries the severity and the versions that fix it, and it works for a single package, as the registry
// lookup of this chore already does. `npm audit` reports on an installed tree, from a lockfile and a network
// install, and this chore has neither when it looks for work.
//
// Only ids, severities and version ranges are taken from an advisory. Its prose is written by strangers and would
// end up in a model's prompt and in the report, so it is never read.
const OSV_QUERY = "https://api.osv.dev/v1/query";
const ECOSYSTEM = "npm";
const TIMEOUT_MS = 20_000;
const MAX_PAGES = 5;
const ADVISORY_ID = /^[\w.-]{1,60}$/;
const VERSION = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(-)?/;

/** Most severe first. "unknown" is an advisory that names no severity: it is not the same as low. */
export const SEVERITIES = ["critical", "high", "moderate", "low", "unknown"];
const SEVERITY_WORDS = new Map([...SEVERITIES.map((word) => [word, word]), ["medium", "moderate"]]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const listOf = (value) => (Array.isArray(value) ? value.filter(isObject) : []);

export function severityOf(advisory) {
  return SEVERITY_WORDS.get(String(advisory?.database_specific?.severity ?? "").toLowerCase()) ?? "unknown";
}

export function worstSeverity(advisories) {
  return SEVERITIES[Math.min(...advisories.map((advisory) => SEVERITIES.indexOf(advisory.severity)))];
}

function parts(version) {
  const match = VERSION.exec(String(version));
  if (!match) throw new Error("not a version");
  return { numbers: [match[1], match[2] ?? 0, match[3] ?? 0].map(Number), pre: match[4] !== undefined };
}

// A pre-release comes before its release. Two pre-releases of one release count as equal: the versions asked about
// are always releases, so their order cannot matter.
function compare(a, b) {
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < 3; i += 1) if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] - right.numbers[i];
  return Number(right.pre) - Number(left.pre);
}

// The last event at or below the version decides, as OSV defines it.
function inRange(version, events) {
  let affected = false;
  let latest = null;
  for (const event of listOf(events)) {
    const [kind, at] = Object.entries(event)[0] ?? [];
    if (!["introduced", "fixed", "last_affected"].includes(kind)) continue;
    const distance = compare(version, at);
    const reached = kind === "last_affected" ? distance > 0 : distance >= 0;
    if (!reached || (latest !== null && compare(at, latest) < 0)) continue;
    latest = at;
    affected = kind === "introduced";
  }
  return affected;
}

/** Does the advisory apply to this version? One whose range cannot be read is taken to apply. */
export function affects(advisory, version) {
  return advisory.affected.some(({ versions, ranges }) => {
    if (versions.includes(version)) return true;
    try {
      return ranges.some((range) => inRange(version, range.events));
    } catch {
      return true;
    }
  });
}

function toAdvisory(raw, name) {
  if (typeof raw.id !== "string" || !ADVISORY_ID.test(raw.id)) throw new Error("OSV sent an advisory without a usable id");
  const affected = listOf(raw.affected)
    .filter((entry) => entry.package?.name === name && entry.package?.ecosystem === ECOSYSTEM)
    .map((entry) => ({
      versions: Array.isArray(entry.versions) ? entry.versions : [],
      ranges: listOf(entry.ranges).filter((range) => range.type === "SEMVER" || range.type === "ECOSYSTEM"),
    }));
  return { id: raw.id, severity: severityOf(raw), affected };
}

/**
 * The advisories OSV has for name@version. Throws when there is no answer, so that is never read as "clean".
 * OSV sends the same empty answer for a package it has never heard of; the registry lookup is what shows it exists.
 */
export async function fetchOsvAdvisories(name, version, { fetch = globalThis.fetch } = {}) {
  const found = [];
  let page;
  for (let n = 0; n < MAX_PAGES; n += 1) {
    let response;
    try {
      response = await fetch(OSV_QUERY, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ package: { name, ecosystem: ECOSYSTEM }, version, ...(page ? { page_token: page } : {}) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(error?.name === "TimeoutError" ? "OSV did not answer in time" : "OSV could not be reached");
    }
    if (!response.ok) throw new Error(`OSV answered HTTP ${response.status}`);
    const body = await response.json().catch(() => null);
    if (!isObject(body) || (body.vulns !== undefined && !Array.isArray(body.vulns))) throw new Error("OSV sent an answer that could not be read");
    // A withdrawn advisory was taken back by its publisher.
    found.push(...listOf(body.vulns).filter((raw) => !raw.withdrawn).map((raw) => toAdvisory(raw, name)));
    page = body.next_page_token;
    if (!page) return found;
  }
  throw new Error("OSV sent more pages than are read");
}
