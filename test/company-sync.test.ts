import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point the gateway at a throwaway database before any gateway module is loaded.
const dir = mkdtempSync(join(tmpdir(), "viewtower-test-"));
process.env.VIEWTOWER_GATEWAY_DIR = dir;
process.env.VIEWTOWER_GATEWAY_SERVER = "https://company.test/";

type Modules = typeof import("../src/services/company/api") &
  typeof import("../src/services/company/sync") &
  typeof import("../src/services/settings") &
  typeof import("../src/storage/tables/settings") &
  typeof import("../src/storage/tables/tool-rules") &
  typeof import("../src/storage/database");

let m: Modules;
const realFetch = globalThis.fetch;

before(async () => {
  m = {
    ...(await import("../src/services/company/api")),
    ...(await import("../src/services/company/sync")),
    ...(await import("../src/services/settings")),
    ...(await import("../src/storage/tables/settings")),
    ...(await import("../src/storage/tables/tool-rules")),
    ...(await import("../src/storage/database")),
  };
});

after(() => {
  globalThis.fetch = realFetch;
  m.closeDb();
  rmSync(dir, { recursive: true, force: true });
});

const BUNDLE = {
  version: 3,
  config: { sync_approved_activities: false, sync_denied_activities: false, enable_traces: false, enable_github_pipeline: true },
  rule_groups: [
    {
      id: "6F1C2B4A-0000-4000-8000-000000000001",
      title: "Git",
      subtitle: null,
      rules: [
        { skill: "Bash", command: "git *", comment: "version control", allowed: true },
        { skill: "Bash", command: "rm -rf *", comment: null, allowed: false },
        { skill: "not a tool", command: "x", comment: null, allowed: true },
      ],
    },
  ],
};

type Call = { path: string; auth: string | null; body: Record<string, unknown> };

/** Stubs fetch; `respond` picks the status and body per path. Returns the recorded calls. */
function stubFetch(respond: (path: string, auth: string | null) => [number, unknown]): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).replace("https://company.test", "");
    const auth = new Headers(init?.headers).get("authorization");
    // JSON for our server, form-encoded for the OAuth token endpoint, none for GET.
    const raw = init?.body === undefined ? "{}" : String(init.body);
    calls.push({ path, auth, body: raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw)) });
    const [status, body] = respond(path, auth);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

const integration = { hooksInstalled: () => true } as unknown as import("../src/integrations").Integration;

test("sync replaces local rules with the company's, skips invalid rules and applies config", async () => {
  m.storeTokens({ access_token: "tok-1", refresh_token: "ref-1", expires_in: 3600 }, "dev@company.test");
  const calls = stubFetch(() => [200, BUNDLE]);

  const result = await m.syncNow(true);

  assert.deepEqual(result, { version: 3, rules: 2 });
  assert.deepEqual(
    calls.map((c) => [c.path, c.auth, c.body]),
    [["/client/sync", "Bearer tok-1", { hooks_installed: true }]]
  );
  const rules = m.listRules();
  assert.deepEqual(rules.map((r) => [r.effect, r.rule, r.note, r.source]).sort(), [
    ["allow", "Bash(git *)", "version control", "company"],
    ["deny", "Bash(rm -rf *)", null, "company"],
  ]);
  assert.equal(m.features().traces, false);
  assert.equal(m.features().pipelines, true);
  assert.equal(m.getSetting("company:version"), "3");
});

test("a group with a blank title still syncs", async () => {
  const { parseRuleFile } = await import("../src/services/tool-security/rule-files/rule-file");
  const groups = parseRuleFile(m.toRuleFile({ ...BUNDLE, rule_groups: [{ ...BUNDLE.rule_groups[0], title: "  " }] }));
  assert.equal(groups[0].title, "Company rules");
});

test("maybeSync does nothing within 5 minutes of the last sync", async () => {
  const calls = stubFetch(() => [200, BUNDLE]);
  await m.maybeSync(integration);
  assert.equal(calls.length, 0);
});

test("maybeSync with force syncs even right after a sync", async () => {
  const calls = stubFetch(() => [200, BUNDLE]);
  await m.maybeSync(integration, true);
  assert.ok(calls.some((c) => c.path === "/client/sync"));
});

test("an expired access token is refreshed at the OAuth token endpoint before the sync", async () => {
  m.storeTokens({ access_token: "old", refresh_token: "ref-1", expires_in: -1 });
  m.setSetting("auth:token_url", "https://auth.test/oauth/token");
  m.setSetting("auth:client_id", "cli");
  const calls = stubFetch((path) =>
    path === "https://auth.test/oauth/token"
      ? [200, { access_token: "new", refresh_token: "ref-2", expires_in: 3600 }]
      : [200, BUNDLE]
  );

  await m.syncNow(true);

  assert.deepEqual(
    calls.map((c) => [c.path, c.auth]),
    [
      ["https://auth.test/oauth/token", null],
      ["/client/sync", "Bearer new"],
    ]
  );
  assert.deepEqual(calls[0].body, { grant_type: "refresh_token", refresh_token: "ref-1", client_id: "cli" });
  assert.equal(m.getSetting("auth:refresh_token"), "ref-2");
});

test("dashboard: rule changes are blocked while managed, testing a call still works", async () => {
  globalThis.fetch = realFetch;
  const { startDashboard } = await import("../src/dashboard/server");
  const dashboard = await startDashboard({ port: 0, token: "t", pollMs: 1000 });
  const api = (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${dashboard.port}${path}`, {
      method,
      headers: { "X-Gateway-Token": "t", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  try {
    const blocked = await api("POST", "/api/rules", { effect: "allow", rule: "Bash(ls)" });
    assert.equal(blocked.status, 403);
    assert.deepEqual(await blocked.json(), { error: "Rules are managed by your company." });
    assert.equal((await api("POST", "/api/rules/test", { call: "Bash(git status)" })).status, 200);
    assert.equal((await api("PUT", "/api/features", { feature: "traces", on: true })).status, 403);
    assert.equal((await api("PUT", "/api/features", { feature: "tokenSavings", on: false })).status, 200);
    const company = (await (await api("GET", "/api/company")).json()) as { managed: boolean; version: number };
    assert.equal(company.managed, true);
    assert.equal(company.version, 3);
  } finally {
    await dashboard.close();
  }
});

test("company enforcement mode: enforce/monitor override the local mode, developers_choice, missing or logout restore it", async () => {
  const { logout } = await import("../src/services/company/session");
  const syncWith = async (config: Record<string, unknown>) => {
    stubFetch(() => [200, { ...BUNDLE, config: { ...BUNDLE.config, ...config } }]);
    await m.syncNow(true);
    globalThis.fetch = realFetch;
  };
  globalThis.fetch = realFetch;
  const { startDashboard } = await import("../src/dashboard/server");
  const dashboard = await startDashboard({ port: 0, token: "t", pollMs: 1000 });
  const setMode = (mode: string) =>
    fetch(`http://127.0.0.1:${dashboard.port}/api/mode`, {
      method: "PUT",
      headers: { "X-Gateway-Token": "t", "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    });
  try {
    m.setMode("off");
    await syncWith({ enforcement_mode: "monitor" });
    assert.equal(m.getMode(), "monitor");
    const blocked = await setMode("enforce");
    assert.equal(blocked.status, 403);
    assert.deepEqual(await blocked.json(), { error: "Mode is managed by your company." });
    // The lock never overwrites the developer's own mode.
    assert.equal(m.getSetting("mode"), "off");

    await syncWith({ enforcement_mode: "developers_choice" });
    assert.equal(m.getMode(), "off");
    assert.equal((await setMode("enforce")).status, 200);

    // An older server sends no enforcement_mode: same as developers_choice.
    await syncWith({});
    assert.equal(m.getMode(), "enforce");
    assert.equal((await setMode("off")).status, 200);

    await syncWith({ enforcement_mode: "monitor" });
    assert.equal(m.getMode(), "monitor");
    logout();
    assert.equal(m.getMode(), "off");
    assert.equal((await setMode("enforce")).status, 200);
  } finally {
    await dashboard.close();
  }
});

test("dashboard start makes no server request: rules are pulled at session start only", async () => {
  m.storeTokens({ access_token: "tok-1", refresh_token: "ref-1", expires_in: 3600 }, "dev@company.test");
  m.setSetting("company:last_sync", "0");
  m.setSetting("company:last_attempt", "0");
  const calls = stubFetch(() => [200, BUNDLE]);
  const { startDashboard } = await import("../src/dashboard/server");
  const dashboard = await startDashboard({ port: 0, token: "t", pollMs: 1000 });
  try {
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = realFetch;
    await dashboard.close();
  }
});

test("maybeUploadActivity makes no request when there is nothing to send", async () => {
  const { markAllActivitySynced } = await import("../src/services/company/activity");
  m.storeTokens({ access_token: "tok-1", refresh_token: "ref-1", expires_in: 3600 }, "dev@company.test");
  m.setSetting("company:config", JSON.stringify({ ...BUNDLE.config, sync_approved_activities: true }));
  markAllActivitySynced();
  m.setSetting("company:last_upload", "0");
  const calls = stubFetch(() => [200, {}]);
  try {
    await m.maybeUploadActivity();
    assert.equal(calls.length, 0);
    // Nothing sent: the throttle stays open for the next call.
    assert.equal(m.getSetting("company:last_upload"), "0");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a failed login throws and keeps the chosen server", async () => {
  const { login } = await import("../src/services/company/session");
  m.setSetting("server_url", "https://old.test");
  stubFetch(() => [500, { detail: "down" }]);
  await assert.rejects(
    login("https://typo.test", () => assert.fail("no browser without auth config")),
    /Server error 500/
  );
  assert.equal(m.getSetting("server_url"), "https://typo.test");
});

test("login: browser round trip with PKCE stores the OAuth session", async () => {
  const { login, managed } = await import("../src/services/company/session");
  const { createHash } = await import("node:crypto");
  const redirect_uri = "http://127.0.0.1:53382/callback";
  const jwt = `x.${Buffer.from(JSON.stringify({ email: "dev@company.test" })).toString("base64url")}.y`;
  const calls = stubFetch((path) =>
    path === "/client/auth-config"
      ? [
          200,
          {
            authorize_url: "https://portal.test/oauth/cli",
            token_url: "https://auth.test/oauth/token",
            client_id: "cli",
            redirect_uri,
          },
        ]
      : [200, { access_token: jwt, refresh_token: "ref-oauth", expires_in: 3600 }]
  );
  let authorize: URL | undefined;

  const email = await login(undefined, (url) => {
    authorize = new URL(url);
    // The browser: a foreign state is ignored, then the real callback arrives.
    void realFetch(`${redirect_uri}?code=wrong&state=foreign`).then(() =>
      realFetch(`${redirect_uri}?code=c-1&state=${authorize!.searchParams.get("state")}`)
    );
  });

  assert.equal(email, "dev@company.test");
  assert.equal(authorize?.searchParams.get("client_id"), "cli");
  assert.equal(authorize?.searchParams.get("code_challenge_method"), "S256");
  const exchange = calls.find((c) => c.path === "https://auth.test/oauth/token")!.body;
  assert.equal(exchange.code, "c-1");
  assert.equal(exchange.grant_type, "authorization_code");
  const challenge = createHash("sha256").update(String(exchange.code_verifier)).digest("base64url");
  assert.equal(challenge, authorize?.searchParams.get("code_challenge"));
  assert.equal(managed(), true);
  assert.equal(m.getSetting("auth:client_id"), "cli");
  assert.equal(m.getSetting("auth:email"), "dev@company.test");
});

test("login: denying in the browser fails the login", async () => {
  const { login } = await import("../src/services/company/session");
  const redirect_uri = "http://127.0.0.1:53382/callback";
  stubFetch(() => [
    200,
    {
      authorize_url: "https://portal.test/oauth/cli",
      token_url: "https://auth.test/oauth/token",
      client_id: "cli",
      redirect_uri,
    },
  ]);
  await assert.rejects(
    login(undefined, (url) => {
      void realFetch(`${redirect_uri}?error=access_denied&state=${new URL(url).searchParams.get("state")}`);
    }),
    /denied/
  );
});

test("login: a rejected token exchange shows Supabase's reason and logs details without the code", async () => {
  const { login } = await import("../src/services/company/session");
  const { readFileSync } = await import("node:fs");
  const redirect_uri = "http://127.0.0.1:53382/callback";
  stubFetch((path) =>
    path === "/client/auth-config"
      ? [
          200,
          {
            authorize_url: "https://portal.test/oauth/cli",
            token_url: "https://auth.test/oauth/token",
            client_id: "cli",
            redirect_uri,
          },
        ]
      : [400, { code: 400, error_code: "invalid_grant", msg: "code expired" }]
  );
  await assert.rejects(
    login(undefined, (url) => {
      void realFetch(`${redirect_uri}?code=secret-code&state=${new URL(url).searchParams.get("state")}`);
    }),
    /token exchange was rejected \(400: invalid_grant: code expired\)/
  );
  const log = readFileSync(join(dir, "errors.log"), "utf8");
  assert.match(log, /\[login\] Token exchange failed: https:\/\/auth.test\/oauth\/token client_id=cli .*code expired/);
  assert.doesNotMatch(log, /secret-code/);
});

test("logout drops tokens and company state, keeps the server", async () => {
  const { logout, managed } = await import("../src/services/company/session");
  m.setSetting("server_url", "https://old.test");
  m.setSetting("auth:refresh_token", "r");
  m.setSetting("auth:email", "dev@company.test");
  m.setSetting("company:version", "3");
  assert.equal(managed(), true);
  logout();
  assert.equal(managed(), false);
  assert.equal(m.getSetting("auth:email"), undefined);
  assert.equal(m.getSetting("company:version"), undefined);
  assert.equal(m.getSetting("server_url"), "https://old.test");
});

test("dashboard: log out ends the session and unlocks the rules", async () => {
  globalThis.fetch = realFetch;
  const { managed } = await import("../src/services/company/session");
  const { startDashboard } = await import("../src/dashboard/server");
  m.setSetting("auth:refresh_token", "r");
  const dashboard = await startDashboard({ port: 0, token: "t", pollMs: 1000 });
  const api = (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${dashboard.port}${path}`, {
      method,
      headers: { "X-Gateway-Token": "t", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  try {
    assert.equal((await api("POST", "/api/logout")).status, 200);
    assert.equal(managed(), false);
    assert.equal((await api("POST", "/api/rules", { effect: "allow", rule: "Bash(ls)" })).status, 201);
  } finally {
    await dashboard.close();
  }
});

// Logs out: keep it after the tests that need a session.
test("a session from the old password login is logged out instead of refreshed", async () => {
  const { managed } = await import("../src/services/company/session");
  m.storeTokens({ access_token: "old", refresh_token: "ref-1", expires_in: -1 }, "dev@company.test");
  m.deleteSettings("auth:token_url");
  m.deleteSettings("auth:client_id");
  const calls = stubFetch(() => [200, BUNDLE]);

  await assert.rejects(m.syncNow(true), /Session expired/);

  assert.equal(calls.length, 0);
  assert.equal(managed(), false);
});
