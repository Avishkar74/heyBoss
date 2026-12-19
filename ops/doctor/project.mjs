// SonarQube Cloud and GitHub: what has to exist before a change can be judged and published. Reads only.
import path from "node:path";
import {
  API_URL,
  API_VERSION,
  CLIENT_ID_KEY,
  DEVICE_PAGE_URL,
  TOKEN_KEY,
  connectionFileFor,
  githubNameOf,
  originOf,
  parseConnection,
  validateConnection,
  validateToken,
  verifyLocalClone,
} from "../connect/github.mjs";
import { fail, http, isText, isTransient, off, offline, ok, reasonOf, unchecked, unobserved } from "./result.mjs";

const PROPERTIES = "sonar-project.properties";
const SCAN_ACTION = "SonarSource/sonarqube-scan-action";
const SECRET_REF = "secrets.SONAR_TOKEN";
const RERUN_SONAR = "run `node ops/cli.mjs doctor --only sonar` again";
const RERUN_GITHUB = "run `node ops/cli.mjs doctor --only github` again";

export function withoutTrailingSlashes(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end -= 1;
  return text.slice(0, end);
}

const sonarHost = (ctx) => (isText(ctx.env.SONAR_HOST) ? withoutTrailingSlashes(ctx.env.SONAR_HOST.trim()) : "https://sonarcloud.io");

function properties(ctx) {
  let text;
  try {
    text = ctx.fs.readFileSync(path.join(ctx.home, PROPERTIES), "utf8");
  } catch {
    return null;
  }
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0 && !line.trim().startsWith("#")) values[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return values;
}

async function sonarProperties(ctx) {
  const values = properties(ctx);
  if (!values) return fail(`${PROPERTIES} is missing or unreadable`, `create ${PROPERTIES} with sonar.projectKey=<key> and sonar.organization=<org>`);
  const missing = ["sonar.projectKey", "sonar.organization"].filter((key) => !isText(values[key]));
  if (missing.length > 0) {
    return fail(`${PROPERTIES} has no ${missing.join(" or ")}`, `add ${missing.map((key) => `${key}=<value>`).join(" and ")} to ${PROPERTIES}`);
  }
  return ok(`projectKey ${values["sonar.projectKey"]}, organization ${values["sonar.organization"]}`);
}

function workflows(ctx) {
  const dir = path.join(ctx.home, ".github", "workflows");
  try {
    return ctx.fs
      .readdirSync(dir)
      .filter((name) => /\.ya?ml$/i.test(name))
      .map((name) => ({ name: `.github/workflows/${name}`, text: ctx.fs.readFileSync(path.join(dir, name), "utf8").replace(/(^|\s)#.*$/gm, "") }));
  } catch {
    return [];
  }
}

async function sonarWorkflow(ctx) {
  const scanning = workflows(ctx).filter(({ text }) => text.includes(`${SCAN_ACTION}@`));
  if (scanning.length === 0) {
    return fail(
      `no workflow under .github/workflows uses ${SCAN_ACTION}`,
      `add a step \`uses: ${SCAN_ACTION}@v7\` with env SONAR_TOKEN: \${{ ${SECRET_REF} }} in .github/workflows/sonar.yml`,
    );
  }
  const complete = scanning.find(({ text }) => text.includes(SECRET_REF));
  if (!complete) {
    return fail(`${scanning[0].name} does not reference ${SECRET_REF}`, `add env SONAR_TOKEN: \${{ ${SECRET_REF} }} to the scan step in ${scanning[0].name}`);
  }
  return ok(`${complete.name} runs ${SCAN_ACTION} with ${SECRET_REF}`);
}

// The key to ask the host about, or the result that says why nothing can be asked.
function keyOf(ctx) {
  const key = properties(ctx)?.["sonar.projectKey"];
  if (!isText(key)) return { result: unchecked("there is no sonar.projectKey to look up", `set sonar.projectKey in ${PROPERTIES}, then ${RERUN_SONAR}`) };
  if (ctx.offline) return { result: offline() };
  return { key, encoded: encodeURIComponent(key) };
}

const createProject = () => `create the project in SonarQube Cloud (import the repository) and set sonar.projectKey in ${PROPERTIES} to its key`;

async function sonarProject(ctx) {
  const { key, encoded, result } = keyOf(ctx);
  if (result) return result;
  const answer = await http(ctx, `${sonarHost(ctx)}/api/components/show?component=${encoded}`);
  const missed = unobserved("SonarQube", answer, RERUN_SONAR);
  if (missed) return missed;
  if (answer.status === 404) return fail(`project ${key} does not exist on ${sonarHost(ctx)}`, createProject());
  if (answer.status !== 200 || answer.body?.component?.key !== key) {
    return unchecked(`an anonymous read of project ${key} answered HTTP ${answer.status}`, `open ${sonarHost(ctx)}/project/overview?id=${encoded} while signed in`);
  }
  return ok(`project ${key} exists on ${sonarHost(ctx)}`);
}

async function sonarAnalysis(ctx) {
  const { key, encoded, result } = keyOf(ctx);
  if (result) return result;
  const answer = await http(ctx, `${sonarHost(ctx)}/api/project_branches/list?project=${encoded}`);
  const missed = unobserved("SonarQube", answer, RERUN_SONAR);
  if (missed) return missed;
  if (answer.status === 404) return fail(`project ${key} does not exist, so it has no analysis`, createProject());
  if (answer.status !== 200 || !Array.isArray(answer.body?.branches)) {
    return unchecked(`the branch list answered HTTP ${answer.status}`, `open ${sonarHost(ctx)}/project/overview?id=${encoded} while signed in`);
  }
  const analysed = answer.body.branches.find((branch) => isText(branch?.analysisDate));
  if (!analysed) return fail("no analysis yet", "push a branch so the workflow runs: `git push origin <branch>` (main or nightshift/**)");
  return ok(`branch ${analysed.name} was analysed at ${analysed.analysisDate}`);
}

// The connection file's "github" value: { github }, or { missing: true }, or { error } naming the field.
function connectionOf(ctx) {
  const file = connectionFileFor(ctx.home);
  let text;
  try {
    text = ctx.fs.readFileSync(file, "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? { file, missing: true } : { file, error: `could not read ${file}: ${error?.code ?? "read error"}` };
  }
  try {
    return { file, github: validateConnection(parseConnection(text, file).github) };
  } catch (error) {
    return { file, error: error.message };
  }
}

async function repositoryName(ctx) {
  const { github } = connectionOf(ctx);
  if (github) return github.repo.fullName;
  return githubNameOf(await originOf(ctx.home, ctx.run, ctx.processEnv));
}

async function sonarSecret(ctx) {
  const fullName = await repositoryName(ctx);
  if (!fullName) return unchecked("the GitHub repository is unknown", "run `node ops/cli.mjs connect github`, or add a github.com origin remote");
  const page = `https://github.com/${fullName}/settings/secrets/actions`;
  const how = `look for the secret SONAR_TOKEN at ${page}`;
  if (ctx.offline) return offline();
  const token = ctx.env[TOKEN_KEY];
  if (!isText(token)) return unchecked(`no ${TOKEN_KEY}, so the repository secrets cannot be read`, how);
  const answer = await http(ctx, `${API_URL}/repos/${fullName}/actions/secrets/SONAR_TOKEN`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token.trim()}`,
      "x-github-api-version": API_VERSION,
      "user-agent": "nightshift",
    },
  });
  const missed = unobserved("GitHub", answer, how);
  if (missed) return missed;
  if (answer.status === 404) return fail(`${fullName} has no Actions secret SONAR_TOKEN`, `add a repository secret named SONAR_TOKEN at ${page}`);
  if (answer.status !== 200) return unchecked(`GitHub answered HTTP ${answer.status}: this token may not read secrets`, how);
  return ok(`${fullName} has the Actions secret SONAR_TOKEN`);
}

async function sonarToken(ctx) {
  const token = ctx.env.SONAR_TOKEN;
  if (!isText(token)) return off("only CI needs it; to check one locally, set SONAR_TOKEN in .env.local");
  if (ctx.offline) return offline();
  const host = sonarHost(ctx);
  if (!host.startsWith("https://")) return fail("SONAR_HOST is not https, so the token is not sent", "set SONAR_HOST to an https URL or unset it");
  const basic = Buffer.from(`${token.trim()}:`).toString("base64");
  ctx.secrets.push(basic);
  const answer = await http(ctx, `${host}/api/authentication/validate`, { headers: { authorization: `Basic ${basic}` } });
  const missed = unobserved("SonarQube", answer, RERUN_SONAR);
  if (missed) return missed;
  if (answer.status !== 200 || answer.body?.valid !== true) {
    return fail(
      "the local SONAR_TOKEN was not accepted",
      `generate a new token at ${host}/account/security and put it in SONAR_TOKEN in .env.local, or remove SONAR_TOKEN there`,
    );
  }
  return ok("the local SONAR_TOKEN is valid");
}

function connectSteps(ctx) {
  const register = isText(ctx.env[CLIENT_ID_KEY])
    ? ""
    : `first register an OAuth app (README.md section "Register the GitHub OAuth App") and set ${CLIENT_ID_KEY} in .env.local; then `;
  return `${register}run \`node ops/cli.mjs connect github\`, open ${DEVICE_PAGE_URL}, enter the code it shows and choose the repository`;
}

async function githubToken(ctx) {
  if (!isText(ctx.env[TOKEN_KEY])) return fail(`${TOKEN_KEY} is not set`, connectSteps(ctx));
  return ok(`${TOKEN_KEY} is set`);
}

async function githubAuth(ctx) {
  const token = ctx.env[TOKEN_KEY];
  if (!isText(token)) return unchecked("there is no token to validate", connectSteps(ctx));
  if (ctx.offline) return offline();
  const reauth = "run `node ops/cli.mjs connect github --reauth`";
  let account;
  try {
    account = await validateToken({ token: token.trim(), fetch: ctx.fetch });
  } catch (error) {
    if (error?.code === "network" || isTransient(error?.status)) return unchecked(`could not reach GitHub: ${reasonOf(ctx, error)}`, RERUN_GITHUB);
    return fail(`GitHub did not accept the token (HTTP ${error?.status ?? "unknown"})`, reauth);
  }
  const scopes = account.scopes.join(", ") || "none reported";
  if (!account.scopes.includes("repo")) return fail(`${account.login}'s token lacks the repo scope (scopes: ${scopes})`, reauth);
  return ok(`signed in as ${account.login} (scopes: ${scopes})`);
}

async function githubConnection(ctx) {
  const { file, github, missing, error } = connectionOf(ctx);
  if (missing) return fail(`there is no connection file at ${file}`, "run `node ops/cli.mjs connect github`");
  if (error) return fail(error, `delete ${file} and run \`node ops/cli.mjs connect github\``);
  return ok(`the connection file is valid and names ${github.repo.fullName}`);
}

async function githubClone(ctx) {
  const { github } = connectionOf(ctx);
  const how = "run `node ops/cli.mjs connect github --local <path of your clone>`";
  if (!github) return unchecked("there is no valid connection file, so no clone to verify", how);
  if (!isText(github.localPath)) return unchecked("the connection file records no localPath", how);
  try {
    await verifyLocalClone({ localPath: github.localPath, fullName: github.repo.fullName, exec: ctx.run });
  } catch (error) {
    return fail(
      error.message,
      `run \`git -C "${github.localPath}" remote set-url origin https://github.com/${github.repo.fullName}.git\`, or ${how}`,
    );
  }
  return ok(`the local clone's origin is ${github.repo.fullName}`);
}

export const PROJECT_CHECKS = Object.freeze([
  { id: "sonar-properties", group: "sonar", required: true, run: sonarProperties },
  { id: "sonar-workflow", group: "sonar", required: true, run: sonarWorkflow },
  { id: "sonar-project", group: "sonar", required: true, env: true, run: sonarProject },
  { id: "sonar-analysis", group: "sonar", required: true, env: true, run: sonarAnalysis },
  { id: "sonar-secret", group: "sonar", required: true, env: true, run: sonarSecret },
  { id: "sonar-token", group: "sonar", required: true, env: true, run: sonarToken },
  { id: "github-token", group: "github", required: true, env: true, run: githubToken },
  { id: "github-auth", group: "github", required: true, env: true, run: githubAuth },
  { id: "github-connection", group: "github", required: true, run: githubConnection },
  { id: "github-clone", group: "github", required: true, run: githubClone },
]);
