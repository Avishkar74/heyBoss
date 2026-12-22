// The few GitHub reads the babysitter makes, with the token `connect github` stored. Read-only: nothing here can
// change a pull request. The token goes in the Authorization header and never into a message.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API_URL, API_VERSION, connectionFileFor, readConnection } from "../../connect/github.mjs";
import { loadEnvFile } from "../../report/envfile.mjs";

const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TIMEOUT_MS = 30_000;
export const PAGE = 100;

/** { login, fullName, defaultBranch, token } of the connected account and repository, or null. */
export function readAccess({ home = HOME, env = loadEnvFile(path.join(home, ".env.local")) } = {}) {
  const github = readConnection(connectionFileFor(home))?.github;
  const token = String(env.NIGHTSHIFT_GITHUB_TOKEN ?? "").trim();
  if (!github?.login || !github.repo?.fullName || token === "") return null;
  return { login: github.login, fullName: github.repo.fullName, defaultBranch: github.repo.defaultBranch ?? "main", token };
}

export function createGitHub({ fullName, token, fetch = globalThis.fetch }) {
  async function get(target) {
    let response;
    try {
      // A log is served from another host after a redirect; fetch drops the Authorization header there.
      response = await fetch(`${API_URL}/repos/${fullName}/${target}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": API_VERSION },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new Error("GitHub could not be reached");
    }
    if (response.status === 401) throw Object.assign(new Error("GitHub refused the stored token, HTTP 401: run `node ops/cli.mjs connect github --reauth`"), { status: 401 });
    if (!response.ok) throw Object.assign(new Error(`GitHub answered HTTP ${Number(response.status)}`), { status: response.status });
    return response;
  }
  const json = async (target) => (await get(target)).json();
  return {
    openPulls: () => json(`pulls?state=open&per_page=${PAGE}`),
    checks: async (sha) => (await json(`commits/${sha}/check-runs?per_page=${PAGE}`)).check_runs ?? [],
    changedFiles: (number) => json(`pulls/${number}/files?per_page=${PAGE}`),
    steps: async (job) => (await json(`actions/jobs/${job}`)).steps ?? [],
    log: async (job) => (await get(`actions/jobs/${job}/logs`)).text(),
  };
}
