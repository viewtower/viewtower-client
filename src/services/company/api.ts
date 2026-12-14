import { getSetting, setSetting } from "../../storage/tables/settings";
import { expireSession } from "./session";

// Calls to the company server (coding-gateway-service), authenticated with the developer's Supabase tokens.
// Tokens come from the Supabase OAuth server (browser login) and are refreshed at its token endpoint.

export interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

export function serverUrl(): string {
  return (process.env.VIEWTOWER_GATEWAY_SERVER || getSetting("server_url") || "https://coding-gateway.p.viewtower.ai").replace(
    /\/+$/,
    ""
  );
}

export function storeTokens(t: Tokens, email?: string): void {
  setSetting("auth:access_token", t.access_token);
  setSetting("auth:refresh_token", t.refresh_token);
  setSetting("auth:expires_at", String(Date.now() + t.expires_in * 1000));
  if (email) setSetting("auth:email", email);
}

function send(method: string, path: string, body: unknown, token?: string): Promise<Response> {
  return fetch(serverUrl() + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
}

async function parse<T>(res: Response): Promise<T> {
  // Our server answers {detail}, OAuth {error, error_description}, Supabase Auth {error_code, msg}.
  const body = await res.text().catch(() => "");
  let data: { detail?: unknown; error?: unknown; error_description?: unknown; error_code?: unknown; msg?: unknown } = {};
  try {
    data = JSON.parse(body);
  } catch {
    // Not JSON: the raw text is the reason (below).
  }
  if (!res.ok) {
    const code = data.error ?? data.error_code;
    const text = data.detail ?? data.error_description ?? data.msg;
    const reason = [code, text]
      .filter((x) => x !== undefined)
      .map((x) => (typeof x === "string" ? x : JSON.stringify(x)))
      .join(": ");
    const detail = reason || body.trim().slice(0, 200) || res.statusText;
    throw Object.assign(new Error(`Server error ${res.status}: ${detail}`), { status: res.status, body });
  }
  return data as T;
}

export async function get<T>(path: string): Promise<T> {
  return parse<T>(await fetch(serverUrl() + path, { signal: AbortSignal.timeout(3000) }));
}

/** POST to the OAuth token endpoint (code exchange or refresh), form-encoded as OAuth requires. */
export async function oauthToken(tokenUrl: string, params: Record<string, string>): Promise<Tokens> {
  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  return parse<Tokens>(res);
}

async function refresh(): Promise<string> {
  const refresh_token = getSetting("auth:refresh_token");
  if (!refresh_token) throw new Error("Not logged in. Run: viewtower login");
  const token_url = getSetting("auth:token_url");
  const client_id = getSetting("auth:client_id");
  if (!token_url || !client_id) {
    // A session from the old password login: it can't be refreshed at the OAuth server.
    expireSession();
    throw new Error("Session expired. Run: viewtower login");
  }
  let t: Tokens;
  try {
    t = await oauthToken(token_url, { grant_type: "refresh_token", refresh_token, client_id });
  } catch (err) {
    // 400/401: Supabase ended the session (logged out elsewhere, expired, revoked). Offline, timeouts and 5xx keep it.
    const status = (err as { status?: number }).status;
    if (status !== 400 && status !== 401) throw err;
    expireSession();
    throw new Error(`Session expired (${err instanceof Error ? err.message : String(err)}). Run: viewtower login`);
  }
  storeTokens(t);
  return t.access_token;
}

/** JSON call. With `auth`, an expired (or rejected) access token is refreshed once and the call retried. */
export async function request<T>(method: string, path: string, body: unknown, auth: boolean): Promise<T> {
  if (!auth) return parse<T>(await send(method, path, body));
  let token = getSetting("auth:access_token");
  let refreshed = false;
  if (!token || Number(getSetting("auth:expires_at") ?? 0) < Date.now() + 60_000) {
    token = await refresh();
    refreshed = true;
  }
  let res = await send(method, path, body, token);
  if (res.status === 401 && !refreshed) res = await send(method, path, body, await refresh());
  return parse<T>(res);
}

export function post<T>(path: string, body: unknown, auth: boolean): Promise<T> {
  return request<T>("POST", path, body, auth);
}
