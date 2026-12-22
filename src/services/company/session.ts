import { createHash, randomBytes } from "node:crypto";
import { writeOrgContent } from "../../integrations/org-content";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { logError } from "../../helpers/errors";
import { GATEWAY_DIR } from "../../storage/database";
import { deleteSettings, getSetting, setSetting } from "../../storage/tables/settings";
import { markAllActivitySynced } from "./activity";
import { get, oauthToken, storeTokens } from "./api";

interface AuthConfig {
  authorize_url: string;
  token_url: string;
  client_id: string;
  redirect_uri: string;
}

const LOGIN_TIMEOUT_MS = 5 * 60_000;

/**
 * Browser login (OAuth Authorization Code + PKCE, loopback redirect): `open` gets the authorize URL, the user logs in
 * there (password, Google, …) and the browser comes back to a local callback with the code. Returns the email.
 */
export async function login(server: string | undefined, open: (url: string) => void): Promise<string | undefined> {
  if (server) setSetting("server_url", server);
  const cfg = await get<AuthConfig>("/client/auth-config");
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const url = new URL(cfg.authorize_url);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: cfg.client_id,
    redirect_uri: cfg.redirect_uri,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const code = await waitForCode(cfg.redirect_uri, state, () => open(url.href));
  let tokens;
  try {
    tokens = await oauthToken(cfg.token_url, {
      grant_type: "authorization_code",
      code,
      redirect_uri: cfg.redirect_uri,
      client_id: cfg.client_id,
      code_verifier: verifier,
    });
  } catch (err) {
    // No code or verifier in the log: they are secrets.
    const { status, body } = err as { status?: number; body?: string };
    logError(
      "login",
      `Token exchange failed: ${cfg.token_url} client_id=${cfg.client_id} redirect_uri=${cfg.redirect_uri} status=${status ?? "-"} body=${body ?? String(err)}`
    );
    const reason = err instanceof Error ? err.message.replace(/^Server error /, "") : String(err);
    throw new Error(`Login failed: the token exchange was rejected (${reason}).\nDetails in ${join(GATEWAY_DIR, "errors.log")}`);
  }
  // Before the new tokens exist: calls logged so far (any earlier user's) are never sent with them.
  markAllActivitySynced();
  deleteSettings("notice:");
  // The next sync fetches the full bundle: a version synced under another login may match the new company's.
  deleteSettings("company:version");
  // So a company without rules starts this login with the local mode off again.
  deleteSettings("company:rules_enabled");
  const email = emailOf(tokens.access_token);
  storeTokens(tokens, email);
  setSetting("auth:token_url", cfg.token_url);
  setSetting("auth:client_id", cfg.client_id);
  return email;
}

/** Listens on the redirect URI until the browser brings the code back (or the user denies / it times out). */
function waitForCode(redirectUri: string, state: string, onListening: () => void): Promise<string> {
  const { port, pathname } = new URL(redirectUri);
  return new Promise((resolve, reject) => {
    const finish = (err: Error | undefined, code?: string) => {
      clearTimeout(timer);
      server.close();
      if (err) reject(err);
      else resolve(code!);
    };
    const server = createServer((req, res) => {
      const q = new URL(req.url ?? "/", redirectUri).searchParams;
      // Other paths and foreign state (not our browser round trip) are ignored; the login keeps waiting.
      if (new URL(req.url ?? "/", redirectUri).pathname !== pathname || q.get("state") !== state) {
        res.writeHead(400, { Connection: "close" }).end();
        return;
      }
      const error = q.get("error");
      const code = q.get("code");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(
        page(
          code && !error
            ? "Logged in. You can close this tab and return to the terminal."
            : "Login failed. Return to the terminal."
        )
      );
      if (code && !error) finish(undefined, code);
      else
        finish(
          new Error(error === "access_denied" ? "Login was denied in the browser." : `Login failed: ${error ?? "no code"}.`)
        );
    });
    const timer = setTimeout(() => finish(new Error("Login timed out after 5 minutes. Run: viewtower login")), LOGIN_TIMEOUT_MS);
    server.on("error", (e: NodeJS.ErrnoException) =>
      finish(e.code === "EADDRINUSE" ? new Error(`Port ${port} is in use (another viewtower login?). Close it and retry.`) : e)
    );
    server.listen(Number(port), "127.0.0.1", onListening);
  });
}

// Inlined: the callback server only answers the redirect, so the page can't fetch assets.
const LOGO = readFileSync(join(__dirname, "../../dashboard/public/assets/viewtower-logo.png")).toString("base64");

function page(message: string): string {
  return `<!doctype html><meta charset="utf-8"><title>viewtower login</title><body style="font-family:system-ui;display:grid;place-items:center;align-content:center;gap:16px;height:90vh;margin:0"><img src="data:image/png;base64,${LOGO}" alt="viewtower" style="max-width:200px"><p>${message}</p></body>`;
}

function emailOf(accessToken: string): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString()) as { email?: unknown };
    return typeof claims.email === "string" ? claims.email : undefined;
  } catch {
    return undefined;
  }
}

/** Ends the company session: tokens and company state go; the last synced rules stay as local, editable rules. */
export function logout(): void {
  markAllActivitySynced(); // unsent calls of this user never go to the next one
  deleteSettings("auth:");
  deleteSettings("company:");
  deleteSettings("notice:");
  writeOrgContent([], [], null); // the company's skills, connectors and provider leave with the login
}

/** The server ended the session (logged out elsewhere, expired, revoked): log out and leave a notice for the agent hooks. */
export function expireSession(): void {
  const email = getSetting("auth:email");
  logout();
  setSetting("notice:session_expired", email ?? "");
}

/** Logged in: the company controls this client's rules and settings. */
export function managed(): boolean {
  return getSetting("auth:refresh_token") !== undefined;
}

/** Logged in and the company uses rules: its rules replace the local ones, which can't be edited here. */
export function rulesManaged(): boolean {
  return managed() && getSetting("company:rules_enabled") !== "false";
}

/** Logged in as an admin of the company: may write rules into the organization. */
export function isAdmin(): boolean {
  return getSetting("company:is_admin") === "true";
}
