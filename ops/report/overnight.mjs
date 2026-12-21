// The overnight sources the briefing reads: Gmail and Google Calendar for the one configured user.
// The user id comes from `userId` in the report config file. With no valid user id nothing is
// created, read or fetched: every source reports "skipped". Results are cached for a short time and
// concurrent calls share one collection, so reloading the page does not call Google every time.
// collect() never throws.
import fs from "node:fs";
import { collectOvernight, calendar, gmail } from "./sources.mjs";
import { createConnectionStore, isValidUserId } from "./connections.mjs";

const FAILED_TTL_MS = 10_000;

function userIdFrom(configFile) {
  if (typeof configFile !== "string" && !(configFile instanceof URL)) return null;
  try {
    const userId = JSON.parse(fs.readFileSync(configFile, "utf8"))?.userId;
    return isValidUserId(userId) ? userId : null;
  } catch {
    return null;
  }
}

export function createOvernightCollector({
  configFile,
  env = process.env,
  store,
  fetch = globalThis.fetch,
  now = Date.now,
  sources,
  ttlMs = 60_000,
  timeoutMs = 10_000,
} = {}) {
  const list = () => sources ?? [gmail(), calendar()];
  const timed = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const skipped = (window) =>
    collectOvernight({ sources: list(), ...window, env, store: { get: () => null }, fetch: timed, now });

  async function gather({ since, until }) {
    const userId = userIdFrom(configFile);
    if (userId === null) return skipped({ since, until });
    let connections;
    try {
      connections = store ?? createConnectionStore({ env });
    } catch {
      return skipped({ since, until });
    }
    return collectOvernight({ sources: list(), since, until, userId, env, store: connections, fetch: timed, now });
  }

  let cached = null; // { key, at, ttl, promise }

  async function collect({ since, until } = {}) {
    try {
      const at = Number(now());
      const key = String(since ?? "");
      if (cached && cached.key === key && (cached.ttl === null || at - cached.at < cached.ttl)) return await cached.promise;
      const entry = { key, at, ttl: null, promise: null };
      entry.promise = gather({ since, until }).then(
        (results) => {
          entry.ttl = results.some((result) => result.status === "failed") ? Math.min(ttlMs, FAILED_TTL_MS) : ttlMs;
          return results;
        },
        () => {
          entry.ttl = Math.min(ttlMs, FAILED_TTL_MS);
          return [];
        },
      );
      cached = entry;
      return await entry.promise;
    } catch {
      return [];
    }
  }

  return { collect };
}
