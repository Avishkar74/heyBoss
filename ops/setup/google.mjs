// `setup --only google`: a loopback sign-in with PKCE, then the doctor's gmail and calendar checks judge it.
import crypto from "node:crypto";
import http from "node:http";
import { gitIgnores } from "../connect/github.mjs";
import { createConnectionStore, isValidUserId } from "../report/connections.mjs";
import { isSavableValue } from "../report/envfile.mjs";
import { authorizationUrl, connect, makePkcePair, PROVIDER } from "../report/google-oauth.mjs";
import { ENV } from "../report/notify.mjs";
import { Interrupted } from "./prompt.mjs";

export const GOOGLE_DOCTOR_GROUPS = Object.freeze(["gmail", "calendar"]);
export const GOOGLE_WAIT_MS = 5 * 60_000;
const ID_ENV = "NIGHTSHIFT_SETUP_GOOGLE_CLIENT_ID";
const SECRET_ENV = "NIGHTSHIFT_SETUP_GOOGLE_CLIENT_SECRET";
// Only these shapes are accepted, so a secret pasted as the id can never end up in the printed URL.
const CLIENT_ID_SHAPE = /^[\w-]+\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET_SHAPE = /^[\w-]+$/;
const USER_RULE = "1-128 characters of A-Z a-z 0-9 . _ @ -";

export const GOOGLE_STEPS = Object.freeze(
  [
    "Open https://console.cloud.google.com/ and create or choose a project.",
    "APIs and Services > Library: enable the Gmail API and the Google Calendar API.",
    "OAuth consent screen: User type External, and add your own Google address under Test users (the app stays in Testing; the scopes are read-only, gmail.readonly and calendar.readonly).",
    "Credentials > Create credentials > OAuth client ID > Application type Desktop app.",
    "Copy the Client ID and the Client secret.",
    "A grant given while the app is in Testing expires after 7 days (Google's rule), so you will have to repeat this setup weekly unless the app is published. Publishing is your decision.",
  ].map((step, i) => `  ${i + 1}. ${step}`),
);

const PAGE = "<!doctype html><meta charset=\"utf-8\"><title>Nightshift</title><p>You can close this tab.</p>\n";
const REJECTED_PAGE = "<!doctype html><meta charset=\"utf-8\"><title>Nightshift</title><p>This request was not accepted.</p>\n";

function answer(res, status, body, done) {
  if (done) res.once("close", done);
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close" });
  res.end(body);
}

// The one callback: GET / with the exact state. Anything else is turned away and the wait goes on.
function callbackHandler({ state, onCode, onMismatch }) {
  let used = false;
  return (req, res) => {
    const [route, ...query] = String(req.url).split("?");
    if (used || route !== "/") return answer(res, 404, REJECTED_PAGE);
    if (req.method !== "GET") return answer(res, 405, REJECTED_PAGE);
    const params = new URLSearchParams(query.join("?"));
    if (params.get("state") !== state) {
      onMismatch();
      return answer(res, 400, REJECTED_PAGE);
    }
    used = true;
    return answer(res, 200, PAGE, () => onCode({ error: params.get("error"), code: params.get("code") }));
  };
}

/**
 * Serves 127.0.0.1 on an ephemeral port until the callback, the timeout or an interrupt, and always closes.
 * `announce(redirectUri)` prints the URL to open once the port is known.
 */
async function waitForCode({ session, state, announce, interrupt, refuse }) {
  const createServer = session.deps.createServer ?? http.createServer;
  const timers = session.deps.timers ?? globalThis;
  let server;
  let timer;
  let redirectUri;
  try {
    const result = await new Promise((resolve, reject) => {
      interrupt.then(reject);
      server = createServer(
        callbackHandler({
          state,
          onCode: resolve,
          onMismatch: () => session.say("[refused] google: a callback with the wrong state was ignored; still waiting"),
        }),
      );
      server.on("error", () => reject(refuse("could not listen on 127.0.0.1; nothing was saved")));
      server.listen(0, "127.0.0.1", () => {
        redirectUri = `http://127.0.0.1:${server.address().port}`;
        timer = timers.setTimeout(() => reject(refuse("no answer from Google within 5 minutes; nothing was saved, run setup again")), GOOGLE_WAIT_MS);
        announce(redirectUri);
      });
    });
    return { ...result, redirectUri };
  } finally {
    timers.clearTimeout(timer);
    server?.close();
    server?.closeAllConnections?.();
  }
}

// What the exchange failed on, in words that hold nothing Google or the network sent back.
function exchangeRefusal(error) {
  if (error?.name !== "OAuthError") return "could not write the connection store; nothing was saved";
  const message = String(error.message);
  if (message.includes("request failed")) return "could not reach Google to exchange the code; nothing was saved, check the network and run setup again";
  if (message.includes("(invalid_client)")) return "the client id or secret is wrong: copy them again from Credentials";
  if (message.includes("(invalid_grant)")) return "the code expired: run setup again";
  return `${message}; nothing was saved`;
}

// The doctor refreshes the token as it checks; only a rotated refresh token is worth writing back.
export function doctorStore(store) {
  return {
    get: (userId, provider) => store.get(userId, provider),
    put: (userId, provider, record) => {
      if (store.get(userId, provider)?.refreshToken !== record.refreshToken) store.put(userId, provider, record);
    },
  };
}

export const googleStore = (session) => (session.store ??= session.deps.store ?? createConnectionStore({ env: session.env() }));

const configured = (session, name) => String(session.env()[name] ?? "").trim();

async function askValue(session, { label, saved, secret, valid, help }) {
  const keep = saved === "" ? "Enter skips" : "Enter keeps the saved one";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const typed = (await session.ask(`${label} (${secret ? "not shown; " : ""}${keep}): `, { secret })).trim();
    const value = typed === "" ? saved : typed;
    if (secret && value.length >= 4) session.secrets.push(value);
    if (value === "" || valid(value)) return value;
    session.say(`[FAIL] that ${label} ${help}`);
  }
  return null;
}

const validId = (value) => isSavableValue(value) && CLIENT_ID_SHAPE.test(value);
const validSecret = (value) => isSavableValue(value) && CLIENT_SECRET_SHAPE.test(value);

async function candidates(session, report, { refuse, needsYou }) {
  let clientId;
  let clientSecret;
  if (session.fromEnv) {
    clientId = String(session.processEnv[ID_ENV] ?? "");
    clientSecret = String(session.processEnv[SECRET_ENV] ?? "");
    session.secrets.push(...[clientSecret].filter(Boolean));
    const missing = [ID_ENV, SECRET_ENV].filter((name) => !session.processEnv[name]);
    if (missing.length > 0) throw needsYou(`set ${missing.join(" and ")}; nothing was saved`);
    if (!validId(clientId)) throw refuse("the client id is not a Google OAuth client id (it ends in .apps.googleusercontent.com); nothing was saved");
    if (!validSecret(clientSecret)) throw refuse("the client secret has characters or a length that cannot be saved; nothing was saved");
  } else {
    for (const step of GOOGLE_STEPS) session.say(step);
    clientId = await askValue(session, {
      label: "Google client ID",
      saved: configured(session, ENV.GOOGLE_CLIENT_ID),
      secret: false,
      valid: validId,
      help: "is not a Google OAuth client id (it ends in .apps.googleusercontent.com)",
    });
    if (clientId === "") throw needsYou("no Google client ID was given; nothing was saved");
    if (clientId === null) throw refuse("the Google client ID was not accepted; nothing was saved");
    clientSecret = await askValue(session, {
      label: "Google client secret",
      saved: configured(session, ENV.GOOGLE_CLIENT_SECRET),
      secret: true,
      valid: validSecret,
      help: "has characters or a length that cannot be saved",
    });
    if (clientSecret === "") throw needsYou("no Google client secret was given; nothing was saved");
    if (clientSecret === null) throw refuse("the Google client secret was not accepted; nothing was saved");
  }
  session.secrets.push(clientId);

  let userId = session.flags.user ?? report.json.userId;
  if (userId === undefined || userId === "") {
    if (session.fromEnv || !session.interactive) throw needsYou('no user id: pass --user <id> or add "userId" to ops/nightshift.report.json; nothing was saved');
    userId = (await session.ask(`User id for this Google connection (${USER_RULE}): `)).trim();
    if (userId === "") throw needsYou("no user id was given; nothing was saved");
  }
  if (!isValidUserId(userId)) throw refuse(`invalid user id: use ${USER_RULE}; nothing was saved`);
  return { clientId, clientSecret, userId };
}

// Signs in through the loopback server and lets connect() store the record. Returns nothing secret.
async function signIn(session, { clientId, clientSecret, userId }, { env, store, interrupt, refuse }) {
  const state = crypto.randomBytes(24).toString("base64url");
  const pkce = makePkcePair();
  const callback = await waitForCode({
    session,
    state,
    interrupt,
    refuse,
    announce: (redirectUri) => {
      session.say("Open this URL in your browser, choose your account and allow read-only access (waiting up to 5 minutes):");
      // Written raw: redaction would hide the client id, which the URL needs. It never holds the secret.
      session.write(authorizationUrl({ clientId, redirectUri, state, codeChallenge: pkce.challenge }));
    },
  });
  if (callback.error === "access_denied") throw refuse("Google sign-in was denied (access_denied): nothing was saved; run setup again and choose Allow");
  if (callback.error !== null) throw refuse("Google returned an error instead of a code; nothing was saved, run setup again");
  if (!callback.code) throw refuse("the callback carried no code; nothing was saved, run setup again");
  session.secrets.push(clientSecret, callback.code, pkce.verifier);
  const fetch = (url, init) => session.fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  try {
    await connect({ store, userId, code: callback.code, verifier: pkce.verifier, redirectUri: callback.redirectUri, env, fetch, now: session.deps.now });
  } catch (error) {
    throw refuse(exchangeRefusal(error));
  }
  const record = store.get(userId, PROVIDER);
  session.secrets.push(...[record?.accessToken, record?.refreshToken].filter(Boolean));
}

function restoreRecord(store, userId, previous) {
  try {
    if (previous === null) store.delete(userId, PROVIDER);
    else store.put(userId, PROVIDER, previous);
    return true;
  } catch {
    return false;
  }
}

// A promise that resolves with the Interrupted error on Ctrl-C, and a way to stop listening.
function onInterrupt(session) {
  const signals = session.deps.signals ?? process;
  let handler;
  const interrupt = new Promise((resolve) => {
    handler = () => {
      session.interrupted = true;
      resolve(new Interrupted());
    };
    signals.on("SIGINT", handler);
  });
  return { interrupt, stop: () => signals.off("SIGINT", handler) };
}

/**
 * Runs the whole group. `tools` are the wizard's own judge and file helpers, so the same
 * write, re-check and rollback rules hold as for the other credential groups.
 */
export async function configureGoogle(session, tools) {
  const { refuse, needsYou, check, showProblems, allPass, readReport, snapshot, restore, writeGoogle } = tools;
  const bothUnset = configured(session, ENV.GOOGLE_CLIENT_ID) === "" && configured(session, ENV.GOOGLE_CLIENT_SECRET) === "";
  if (!session.fromEnv && !session.interactive) {
    if (bothUnset) throw needsYou("there is no terminal to ask in; run in one, or use --from-env");
    throw needsYou("there is no terminal to sign in from; run in one, or use --from-env");
  }
  const report = readReport(session, "google");
  const store = googleStore(session);
  if (store.problem?.()) throw refuse("the connection store is damaged; repair or remove it first, nothing was saved");
  const isIgnored = session.deps.isIgnored ?? ((file) => gitIgnores(file, session.exec));
  if (!(await isIgnored(session.envFile))) {
    throw refuse(`git does not confirm that ${session.envFile} is ignored; add .env.local to .gitignore, then run setup again; nothing was saved`);
  }

  const given = await candidates(session, report, { refuse, needsYou });
  const { clientId, clientSecret, userId } = given;
  const env = { ...session.processEnv, [ENV.GOOGLE_CLIENT_ID]: clientId, [ENV.GOOGLE_CLIENT_SECRET]: clientSecret };
  const { interrupt, stop } = onInterrupt(session);
  const stopIfInterrupted = () => {
    if (session.interrupted) throw new Interrupted();
  };
  try {
    const previous = store.get(userId, PROVIDER);
    await signIn(session, given, { env, store, interrupt, refuse });

    let saved = [];
    let problem;
    try {
      stopIfInterrupted();
      const live = await check(session, GOOGLE_DOCTOR_GROUPS, { env, user: userId });
      stopIfInterrupted();
      if (!allPass(live)) {
        showProblems(session, live);
        problem = "the live Gmail and Calendar checks did not pass";
      } else {
        saved = [snapshot(session, session.envFile), snapshot(session, session.reportFile)];
        await writeGoogle(session, { clientId, clientSecret, userId });
        const disk = { ...session.processEnv };
        for (const name of [ENV.GOOGLE_CLIENT_ID, ENV.GOOGLE_CLIENT_SECRET, ID_ENV, SECRET_ENV]) delete disk[name];
        // No user is passed: the check must find it in the report file that was just written.
        const after = await check(session, GOOGLE_DOCTOR_GROUPS, { env: disk, user: null });
        stopIfInterrupted();
        if (!allPass(after)) {
          showProblems(session, after);
          problem = "the check after saving did not pass";
        }
      }
    } catch (error) {
      problem = error;
    }
    if (problem === undefined) return userId;

    const failed = restore(session, saved);
    if (!restoreRecord(store, userId, previous)) failed.push("the connection store record");
    const outcome = failed.length === 0 ? "nothing was kept; the previous files and connection were restored" : `could NOT restore ${failed.join(", ")}; check them by hand`;
    if (problem instanceof Interrupted) {
      if (failed.length > 0) session.say(`[FAIL] google: ${outcome}`);
      throw problem;
    }
    throw refuse(`${problem?.message ?? problem}; ${outcome}`);
  } finally {
    stop();
  }
}
