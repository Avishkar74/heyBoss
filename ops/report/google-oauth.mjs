// Google OAuth 2.0 for installed apps: authorization code with PKCE, read-only Gmail and Calendar
// scopes. Each user connects their own Google account; tokens go only to the connection store.
// The client id and secret come only from NIGHTSHIFT_GOOGLE_CLIENT_ID / _SECRET in the env passed in.
import crypto from "node:crypto";
import { assertUserId } from "./connections.mjs";
import { ENV, isSet, redact } from "./notify.mjs";

export const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const SCOPES = Object.freeze([
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
]);
export const PROVIDER = "google";
// An access token this close to expiry is treated as expired.
export const EXPIRY_SKEW_MS = 60_000;

export class OAuthError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "OAuthError";
    this.code = code;
    if (Array.isArray(details.missing)) this.missing = [...details.missing];
  }
}

// Strips trailing "=" padding with a linear scan from the end.
export function stripTrailingEquals(text) {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 61) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

const base64url = (buffer) => stripTrailingEquals(Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_"));

export function challengeOf(verifier) {
  return base64url(crypto.createHash("sha256").update(String(verifier), "ascii").digest());
}

// RFC 7636: a 43-character verifier from 32 random bytes and its S256 challenge.
export function makePkcePair() {
  const verifier = base64url(crypto.randomBytes(32));
  return { verifier, challenge: challengeOf(verifier), method: "S256" };
}

// Client credentials from env, or a not_configured error naming the missing variables.
export function clientFrom(env) {
  const missing = [];
  if (!isSet(env?.[ENV.GOOGLE_CLIENT_ID])) missing.push(ENV.GOOGLE_CLIENT_ID);
  if (!isSet(env?.[ENV.GOOGLE_CLIENT_SECRET])) missing.push(ENV.GOOGLE_CLIENT_SECRET);
  if (missing.length > 0) throw new OAuthError("not_configured", `google is not configured: missing ${missing.join(", ")}`, { missing });
  return { clientId: String(env[ENV.GOOGLE_CLIENT_ID]).trim(), clientSecret: String(env[ENV.GOOGLE_CLIENT_SECRET]).trim() };
}

export function authorizationUrl({ clientId, redirectUri, state, codeChallenge } = {}) {
  if (!isSet(clientId)) throw new OAuthError("not_configured", `google is not configured: missing ${ENV.GOOGLE_CLIENT_ID}`, { missing: [ENV.GOOGLE_CLIENT_ID] });
  for (const [name, value] of [["redirectUri", redirectUri], ["state", state], ["codeChallenge", codeChallenge]]) {
    if (!isSet(value)) throw new TypeError(`authorizationUrl needs ${name}`);
  }
  const params = new URLSearchParams({
    client_id: String(clientId).trim(),
    redirect_uri: String(redirectUri),
    response_type: "code",
    scope: SCOPES.join(" "),
    state: String(state),
    code_challenge: String(codeChallenge),
    code_challenge_method: "S256",
    access_type: "offline",
    prompt: "consent",
  });
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

const toMs = (value) => {
  const raw = typeof value === "function" ? value() : value;
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === "string") return Date.parse(raw);
  return Number(raw);
};

// An OAuth error identifier such as "invalid_grant" is safe to report; anything else is dropped.
const errorCodeOf = (body) => (typeof body?.error === "string" && /^[a-z_]{1,64}$/.test(body.error) ? ` (${body.error})` : "");

async function postToken(form, { fetch, secrets, label }) {
  let response;
  try {
    response = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
    });
  } catch (error) {
    throw new OAuthError("token_failed", redact(`google ${label} request failed: ${error?.message ?? error}`, secrets));
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const status = response?.status;
  if (!(status >= 200 && status < 300)) {
    throw new OAuthError("token_failed", redact(`google ${label} responded with status ${status}${errorCodeOf(body)}`, secrets));
  }
  if (!isSet(body?.access_token)) throw new OAuthError("token_failed", `google ${label} returned no access token`);
  return body;
}

function grantedScopes(body) {
  return typeof body?.scope === "string" ? body.scope.split(/\s+/).filter(Boolean) : [...SCOPES];
}

// Trades an authorization code for tokens. Stores nothing; returns the token record.
export async function exchangeCode({ code, verifier, redirectUri, env = process.env, fetch = globalThis.fetch, now = Date.now } = {}) {
  const { clientId, clientSecret } = clientFrom(env);
  for (const [name, value] of [["code", code], ["verifier", verifier], ["redirectUri", redirectUri]]) {
    if (!isSet(value)) throw new TypeError(`exchangeCode needs ${name}`);
  }
  const body = await postToken(
    {
      grant_type: "authorization_code",
      code: String(code),
      code_verifier: String(verifier),
      redirect_uri: String(redirectUri),
      client_id: clientId,
      client_secret: clientSecret,
    },
    { fetch, secrets: [clientSecret, code, verifier], label: "code exchange" },
  );
  const scope = grantedScopes(body);
  const extra = scope.filter((granted) => !SCOPES.includes(granted) && !["openid", "email", "profile"].includes(granted));
  if (extra.length > 0) throw new OAuthError("token_failed", "google granted scopes beyond read-only Gmail and Calendar; refusing the token");
  return {
    refreshToken: isSet(body.refresh_token) ? String(body.refresh_token) : null,
    accessToken: String(body.access_token),
    expiresAt: toMs(now) + Math.max(0, Number(body.expires_in) || 0) * 1000,
    tokenType: isSet(body.token_type) ? String(body.token_type) : "Bearer",
    scope,
  };
}

// A valid access token for this user, refreshing (and writing back for this user only) when expired.
export async function getAccessToken({ store, userId, env = process.env, fetch = globalThis.fetch, now = Date.now } = {}) {
  const { clientId, clientSecret } = clientFrom(env);
  assertUserId(userId);
  const record = store?.get(userId, PROVIDER) ?? null;
  if (record === null) throw new OAuthError("not_connected", "google is not connected for this user");
  const at = toMs(now);
  if (isSet(record.accessToken) && Number(record.expiresAt) - EXPIRY_SKEW_MS > at) return String(record.accessToken);
  if (!isSet(record.refreshToken)) throw new OAuthError("not_connected", "google connection for this user has no refresh token; connect again");
  const body = await postToken(
    { grant_type: "refresh_token", refresh_token: String(record.refreshToken), client_id: clientId, client_secret: clientSecret },
    { fetch, secrets: [clientSecret, record.refreshToken, record.accessToken], label: "token refresh" },
  );
  const updated = {
    ...record,
    accessToken: String(body.access_token),
    expiresAt: at + Math.max(0, Number(body.expires_in) || 0) * 1000,
    refreshToken: isSet(body.refresh_token) ? String(body.refresh_token) : record.refreshToken,
  };
  store.put(userId, PROVIDER, updated);
  return updated.accessToken;
}

// Finishes a connection once the user has supplied the authorization code. Returns no token.
export async function connect({ store, userId, code, verifier, redirectUri, env = process.env, fetch = globalThis.fetch, now = Date.now } = {}) {
  assertUserId(userId);
  if (!store || typeof store.put !== "function") throw new TypeError("connect needs a connection store");
  const record = await exchangeCode({ code, verifier, redirectUri, env, fetch, now });
  if (!isSet(record.refreshToken)) {
    throw new OAuthError("token_failed", "google returned no refresh token; revoke the app's access and connect again");
  }
  store.put(userId, PROVIDER, record);
  return { userId, provider: PROVIDER, scope: [...record.scope] };
}
