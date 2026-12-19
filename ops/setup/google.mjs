// `setup --only google`: a loopback sign-in with PKCE, then the doctor's gmail and calendar checks judge it.
import crypto from "node:crypto";
import http from "node:http";
import { gitIgnores } from "../connect/github.mjs";
import { createConnectionStore, isValidUserId } from "../report/connections.mjs";
import { isSavableValue } from "../report/envfile.mjs";
import { authorizationUrl, connect, makePkcePair, PROVIDER } from "../report/google-oauth.mjs";
import { ENV } from "../report/notify.mjs";
import { createJournal } from "./journal.mjs";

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

const MAX_REJECTED = 10;
const MAX_REFUSED_LINES = 3;

function sameState(given, state) {
  const a = Buffer.from(given ?? "");
  const b = Buffer.from(state);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// The one callback: GET / on 127.0.0.1:<port> with the exact state. Anything else is turned away and the wait
// goes on, up to MAX_REJECTED requests.
function callbackHandler({ state, onCode, onRefused, onFlood }) {
  let used = false;
  let rejected = 0;
  let lines = 0;
  const reject = (res, status, why) => {
    if (used) return answer(res, status, REJECTED_PAGE);
    rejected += 1;
    if (why && lines < MAX_REFUSED_LINES) {
      lines += 1;
      onRefused(why);
    }
    return answer(res, status, REJECTED_PAGE, rejected === MAX_REJECTED ? onFlood : undefined);
  };
  return (req, res) => {
    // Before the query is looked at: a page that rebinds its own name to 127.0.0.1 sends that name.
    if (req.headers.host !== `127.0.0.1:${req.socket.localPort}`) return reject(res, 400, "a request for another host");
    if (rejected >= MAX_REJECTED) return answer(res, 404, REJECTED_PAGE);
    const [route, ...query] = String(req.url).split("?");
    if (used || route !== "/") return reject(res, 404);
    if (req.method !== "GET") return reject(res, 405);
    const params = new URLSearchParams(query.join("?"));
    if (!sameState(params.get("state"), state)) return reject(res, 400, "a callback with the wrong state");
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
          onRefused: (why) => session.say(`[refused] google: ${why} was ignored; still waiting`),
          onFlood: () => reject(refuse("too many unexpected requests on the sign-in port; run setup again")),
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

// Holds the new record while it is judged, so the real store is only written once the checks passed.
function memoryStore() {
  const records = new Map();
  const keyOf = (userId, provider) => JSON.stringify([userId, provider]);
  return {
    get: (userId, provider) => structuredClone(records.get(keyOf(userId, provider)) ?? null),
    put: (userId, provider, record) => records.set(keyOf(userId, provider), structuredClone(record)),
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

// Puts the store record back, unless someone else has written it since the wizard did.
function restoreRecord(store, userId, written, undone) {
  try {
    if (store.get(userId, PROVIDER)?.refreshToken !== written.refreshToken) {
      undone.problems.push("could not restore the connection store record: it was changed by someone else; check it by hand");
      return;
    }
    if (written.previous === null) store.delete(userId, PROVIDER);
    else store.put(userId, PROVIDER, written.previous);
    undone.restored.push("the connection store record");
  } catch {
    undone.problems.push("could NOT restore the connection store record; check it by hand");
  }
}

const GOOGLE_REVOKE =
  "google: the access you approved is still valid at Google (the token was discarded here, not revoked); revoke it at https://myaccount.google.com/permissions";

function outcomeOf({ restored, problems }) {
  if (problems.length > 0) return problems.join("; ");
  if (restored.length === 0) return "nothing was saved; the previous files and connection are untouched";
  return "nothing was kept; the previous files and connection were restored";
}

/**
 * Runs the whole group. `tools` are the wizard's own judge and file helpers, so the same
 * write, re-check and rollback rules hold as for the other credential groups.
 */
export async function configureGoogle(session, tools) {
  const { readReport, needsYou, refuse } = tools;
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
  return session.guard.hold(() => signInAndSave(session, store, given, tools));
}

// Sign in, judge the candidate in memory, then write store, .env.local and report, and judge again from disk.
async function signInAndSave(session, store, given, tools) {
  const { refuse, check, showProblems, allPass, writeGoogle, noteInterrupt } = tools;
  const { clientId, clientSecret, userId } = given;
  const env = { ...session.processEnv, [ENV.GOOGLE_CLIENT_ID]: clientId, [ENV.GOOGLE_CLIENT_SECRET]: clientSecret };
  const { interrupted, stopIfInterrupted, unlessInterrupted } = session.guard;
  const pending = memoryStore();
  await signIn(session, given, { env, store: pending, interrupt: interrupted, refuse });

  const journal = createJournal(session.io, session.envFile);
  // Set once the real store has been written.
  let written = null;
  let closed = false;
  let problem;
  try {
    stopIfInterrupted();
    const live = await unlessInterrupted(check(session, GOOGLE_DOCTOR_GROUPS, { env, user: userId, store: pending }));
    if (!allPass(live)) {
      showProblems(session, live);
      problem = "the live Gmail and Calendar checks did not pass";
    } else {
      const record = pending.get(userId, PROVIDER);
      const previous = store.get(userId, PROVIDER);
      store.put(userId, PROVIDER, record);
      written = { previous, refreshToken: record.refreshToken };
      await writeGoogle(session, journal, { clientId, clientSecret, userId });
      const disk = { ...session.processEnv };
      for (const name of [ENV.GOOGLE_CLIENT_ID, ENV.GOOGLE_CLIENT_SECRET, ID_ENV, SECRET_ENV]) delete disk[name];
      // A token the check rotates is the wizard's write too; none is accepted once the group is over.
      const tracked = {
        get: (user, provider) => store.get(user, provider),
        put: (user, provider, next) => {
          if (closed) return;
          store.put(user, provider, next);
          written.refreshToken = next.refreshToken;
        },
      };
      // No user is passed: the check must find it in the report file that was just written.
      const after = await unlessInterrupted(check(session, GOOGLE_DOCTOR_GROUPS, { env: disk, user: null, store: tracked }));
      if (!allPass(after)) {
        showProblems(session, after);
        problem = "the check after saving did not pass";
      }
    }
  } catch (error) {
    problem = error?.message ?? String(error);
  }
  closed = true;
  if (problem === undefined && !session.interrupted) return userId;

  const undone = journal.rollback();
  if (written) restoreRecord(store, userId, written, undone);
  session.say(GOOGLE_REVOKE);
  if (session.interrupted) throw noteInterrupt(session, undone);
  throw refuse(`${problem}; ${outcomeOf(undone)}`);
}
