import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point the gateway at a throwaway database before any gateway module is loaded.
const dir = mkdtempSync(join(tmpdir(), "viewtower-org-"));
process.env.VIEWTOWER_GATEWAY_DIR = dir;
process.env.CLAUDE_CONFIG_DIR = join(dir, "claude"); // never the real ~/.claude
process.env.CODEX_HOME = join(dir, "codex"); // never the real ~/.codex or ~/.agents: syncs and logouts write Codex org content
process.env.XDG_CONFIG_HOME = join(dir, "config"); // never the real opencode plugin or opencode.json
process.env.HOME = process.env.USERPROFILE = dir;
process.env.VIEWTOWER_GATEWAY_SERVER = "https://company.test/";

type Modules = typeof import("../src/services/company/api") &
  typeof import("../src/services/company/sync") &
  typeof import("../src/services/company/session") &
  typeof import("../src/services/tool-security/rules") &
  typeof import("../src/storage/tables/settings") &
  typeof import("../src/storage/tables/tool-calls") &
  typeof import("../src/storage/database");

let m: Modules;
let server: import("../src/dashboard/server").Dashboard;
const realFetch = globalThis.fetch;

const GIT = "6f1c2b4a-0000-4000-8000-000000000001";
const NODE = "6f1c2b4a-0000-4000-8000-000000000002";

const RULES = [
  { skill: "Bash", command: "git *", comment: "version control", allowed: true },
  { skill: "Bash", command: "rm -rf *", comment: null, allowed: false },
];

const BUNDLE = (isAdmin: boolean) => ({
  version: 3,
  is_admin: isAdmin,
  config: { sync_approved_activities: false, sync_denied_activities: false, enable_traces: false, enable_github_pipeline: true },
  rule_groups: [
    { id: GIT, title: "Git", subtitle: null, rules: RULES },
    { id: NODE, title: "Node", subtitle: "npm", rules: [] },
  ],
});

before(async () => {
  m = {
    ...(await import("../src/services/company/api")),
    ...(await import("../src/services/company/sync")),
    ...(await import("../src/services/company/session")),
    ...(await import("../src/services/tool-security/rules")),
    ...(await import("../src/storage/tables/settings")),
    ...(await import("../src/storage/tables/tool-calls")),
    ...(await import("../src/storage/database")),
  };
  const { startDashboard } = await import("../src/dashboard/server");
  server = await startDashboard({ port: 0, token: "t", pollMs: 1000 });
});

after(async () => {
  globalThis.fetch = realFetch;
  await server.close();
  m.closeDb();
  rmSync(dir, { recursive: true, force: true });
});

type Call = { method: string; path: string; body: Record<string, unknown> };

/** Stubs fetch for the company server; `respond` picks the status and body per method and path. */
function stubFetch(respond: (method: string, path: string) => [number, unknown]): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).replace("https://company.test", "");
    const method = init?.method ?? "GET";
    const raw = init?.body === undefined ? "{}" : String(init.body);
    calls.push({ method, path, body: raw.startsWith("{") ? JSON.parse(raw) : {} });
    const [status, body] = respond(method, path);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

/** Logs in and syncs as the admin (or a member) of the company, so the gateway is managed. */
async function managedAs(isAdmin: boolean): Promise<void> {
  m.storeTokens({ access_token: "tok-1", refresh_token: "ref-1", expires_in: 3600 }, "dev@company.test");
  stubFetch(() => [200, BUNDLE(isAdmin)]);
  await m.syncNow(true);
  globalThis.fetch = realFetch;
}

const api = (method: string, path: string, body?: unknown) =>
  realFetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { "X-Gateway-Token": "t", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const localGroupId = (uuid: string) => m.listGroups().find((g) => g.key === `company-${uuid}`)!.id;
const localRuleId = (rule: string) => m.listRules().find((r) => r.rule === rule)!.id;
/** What the page sends with an org write, so a stale page's id can't hit another row. */
const ruleOf = (rule: string) => ({ rule, effect: m.listRules().find((r) => r.rule === rule)!.effect });

/** Logs a Bash call and returns its id. */
function logCall(command: string, decision: "denied" | "would_deny"): number {
  m.insertCall({
    sessionId: "s1",
    project: dir,
    toolName: "Bash",
    toolUseId: `org-${command}`,
    toolInput: { command },
    decision,
  });
  return m.lastCallId();
}

const REMOTE = (rules: Array<{ id: string; command: string; allowed: boolean }>) => [
  {
    id: GIT,
    title: "Git",
    subtitle: null,
    rules: rules.map((r) => ({ skill: "Bash", comment: null, techstack_labels: [], ...r })),
  },
];

test("sync stores the admin role, logout clears it", async () => {
  await managedAs(true);
  assert.equal(m.getSetting("company:is_admin"), "true");
  await managedAs(false);
  assert.equal(m.getSetting("company:is_admin"), "false");
  await managedAs(true);
  m.logout();
  assert.equal(m.getSetting("company:is_admin"), undefined);
});

test("stats say whether the managed user is an admin", async () => {
  await managedAs(true);
  assert.equal(((await (await api("GET", "/api/stats")).json()) as { isAdmin: boolean }).isAdmin, true);
  await managedAs(false);
  assert.equal(((await (await api("GET", "/api/stats")).json()) as { isAdmin: boolean }).isAdmin, false);
  m.logout();
});

test("admin adds a rule to a company group, then the local rules sync", async () => {
  await managedAs(true);
  const withLs = {
    ...BUNDLE(true),
    rule_groups: [
      {
        id: GIT,
        title: "Git",
        subtitle: null,
        rules: [...RULES, { skill: "Bash", command: "ls", comment: null, allowed: true }],
      },
    ],
  };
  const calls = stubFetch((method, path) => (path === `/rule-groups/${GIT}/rules` ? [201, { id: "r-new" }] : [200, withLs]));
  const res = await api("POST", "/api/rules", {
    effect: "allow",
    rule: "Bash(ls)",
    groupId: localGroupId(GIT),
    groupKey: `company-${GIT}`,
  });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 201);
  assert.deepEqual(
    calls.map((c) => [c.method, c.path]),
    [
      ["POST", `/rule-groups/${GIT}/rules`],
      ["POST", "/client/sync"],
    ]
  );
  assert.deepEqual(calls[0].body, { skill: "Bash", command: "ls", comment: null, techstack_labels: [], allowed: true });
  assert.equal(
    m.listRules().some((r) => r.rule === "Bash(ls)" && r.group_id === localGroupId(GIT)),
    true
  );
});

test("admin add into a group that is not the company's is refused without a service call", async () => {
  await managedAs(true);
  const calls = stubFetch(() => [200, BUNDLE(true)]);
  const res = await api("POST", "/api/rules", { effect: "allow", rule: "Bash(ls)", groupId: m.customGroupId() });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Not a company rule group." });
  assert.equal(calls.length, 0);
});

test("service refusal passes its status and message through, nothing changes locally", async () => {
  await managedAs(true);
  const before = m.listRules().length;
  stubFetch(() => [409, { detail: "Rule already exists in group Git" }]);
  const res = await api("POST", "/api/rules", {
    effect: "allow",
    rule: "Bash(ls)",
    groupId: localGroupId(GIT),
    groupKey: `company-${GIT}`,
  });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Server error 409: Rule already exists in group Git" });
  assert.equal(m.listRules().length, before);
});

test("admin deletes an org rule remotely, then syncs; a rule already gone remotely fails and syncs", async () => {
  await managedAs(true);
  const id = localRuleId("Bash(rm -rf *)");
  const calls = stubFetch((method, path) =>
    method === "GET"
      ? [
          200,
          [
            {
              id: GIT,
              title: "Git",
              subtitle: null,
              rules: [
                { id: "remote-1", skill: "Bash", command: "rm -rf *", comment: null, techstack_labels: [], allowed: false },
              ],
            },
          ],
        ]
      : [200, BUNDLE(true)]
  );
  const res = await api("DELETE", `/api/rules/${id}`, ruleOf("Bash(rm -rf *)"));
  globalThis.fetch = realFetch;
  assert.equal(res.status, 200);
  assert.deepEqual(
    calls.map((c) => [c.method, c.path]),
    [
      ["GET", "/rule-groups"],
      ["DELETE", "/rules/remote-1"],
      ["POST", "/client/sync"],
    ]
  );

  await managedAs(true);
  const calls2 = stubFetch((method) => (method === "GET" ? [200, []] : [200, BUNDLE(true)]));
  const gone = await api("DELETE", `/api/rules/${localRuleId("Bash(git *)")}`, ruleOf("Bash(git *)"));
  globalThis.fetch = realFetch;
  assert.equal(gone.status, 400);
  assert.match(((await gone.json()) as { error: string }).error, /Rule already changed in portal, sync and retry/);
  assert.equal(calls2.at(-1)?.path, "/client/sync");
});

test("admin moves an org rule to another company group without losing its comment", async () => {
  await managedAs(true);
  const calls = stubFetch((method, path) =>
    method === "GET"
      ? [
          200,
          [
            {
              id: GIT,
              title: "Git",
              subtitle: null,
              rules: [
                {
                  id: "remote-1",
                  skill: "Bash",
                  command: "git *",
                  comment: "version control",
                  techstack_labels: [],
                  allowed: true,
                },
              ],
            },
          ],
        ]
      : path === "/rules/remote-1"
        ? [200, {}]
        : [200, BUNDLE(true)]
  );
  const res = await api("PATCH", `/api/rules/${localRuleId("Bash(git *)")}`, {
    ...ruleOf("Bash(git *)"),
    groupId: localGroupId(NODE),
    groupKey: `company-${NODE}`,
  });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 200);
  const put = calls.find((c) => c.method === "PUT")!;
  assert.equal(put.path, "/rules/remote-1");
  assert.deepEqual(put.body, {
    skill: "Bash",
    command: "git *",
    comment: "version control",
    techstack_labels: [],
    allowed: true,
    group_id: NODE,
  });
});

test("admin cannot toggle rules or groups, import or reset: refused without a service call", async () => {
  await managedAs(true);
  const calls = stubFetch(() => [200, {}]);
  const attempts = [
    api("PATCH", `/api/rules/${localRuleId("Bash(git *)")}`, { enabled: false }),
    api("PATCH", `/api/rule-groups/${localGroupId(GIT)}`, { enabled: false }),
    api("POST", "/api/rules/import", { file: {} }),
    api("POST", "/api/rules/reset", {}),
  ];
  const statuses = (await Promise.all(attempts)).map((r) => r.status);
  globalThis.fetch = realFetch;
  assert.deepEqual(statuses, [403, 403, 403, 403]);
  assert.equal(calls.length, 0);
});

test("admin creates a group; a failed sync after the write is reported, not an error", async () => {
  await managedAs(true);
  const calls = stubFetch((method, path) =>
    path === "/client/sync"
      ? [500, { detail: "down" }]
      : [201, { id: "6f1c2b4a-0000-4000-8000-000000000003", title: "Docker", subtitle: null, rules: [] }]
  );
  const res = await api("POST", "/api/rule-groups", { title: "Docker", description: "containers" });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { id: null, synced: false });
  assert.deepEqual(calls[0], { method: "POST", path: "/rule-groups", body: { title: "Docker", subtitle: "containers" } });
});

test("admin creates a group: the reply names its local id once synced", async () => {
  await managedAs(true);
  const DOCKER = "6f1c2b4a-0000-4000-8000-000000000003";
  const withDocker = {
    ...BUNDLE(true),
    rule_groups: [...BUNDLE(true).rule_groups, { id: DOCKER, title: "Docker", subtitle: null, rules: [] }],
  };
  stubFetch((method, path) =>
    path === "/client/sync" ? [200, withDocker] : [201, { id: DOCKER, title: "Docker", subtitle: null, rules: [] }]
  );
  const res = await api("POST", "/api/rule-groups", { title: "Docker" });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { id: localGroupId(DOCKER), synced: true });
});

test("admin renames and deletes a company group", async () => {
  await managedAs(true);
  const calls = stubFetch(() => [200, BUNDLE(true)]);
  const key = `company-${GIT}`;
  assert.equal((await api("PATCH", `/api/rule-groups/${localGroupId(GIT)}`, { title: "Git tools", key })).status, 200);
  assert.equal((await api("DELETE", `/api/rule-groups/${localGroupId(GIT)}`, { key })).status, 200);
  globalThis.fetch = realFetch;
  assert.deepEqual(
    calls.map((c) => [c.method, c.path]),
    [
      ["PUT", `/rule-groups/${GIT}`],
      ["POST", "/client/sync"],
      ["DELETE", `/rule-groups/${GIT}`],
      ["POST", "/client/sync"],
    ]
  );
  assert.deepEqual(calls[0].body, { title: "Git tools", subtitle: null });
});

test("a stale page: ids that now name another rule or group are refused without a service call", async () => {
  await managedAs(true);
  const calls = stubFetch(() => [200, BUNDLE(true)]);
  const rm = localRuleId("Bash(rm -rf *)");
  const statuses = [
    await api("DELETE", `/api/rules/${rm}`, ruleOf("Bash(git *)")),
    await api("DELETE", `/api/rules/${rm}`),
    await api("PATCH", `/api/rules/${rm}`, {
      ...ruleOf("Bash(rm -rf *)"),
      groupId: localGroupId(NODE),
      groupKey: `company-${GIT}`,
    }),
    await api("DELETE", `/api/rule-groups/${localGroupId(NODE)}`, { key: `company-${GIT}` }),
    await api("PATCH", `/api/rule-groups/${localGroupId(NODE)}`, { title: "x", key: `company-${GIT}` }),
    await api("POST", "/api/rules", {
      effect: "allow",
      rule: "Bash(ls)",
      groupId: localGroupId(NODE),
      groupKey: `company-${GIT}`,
    }),
  ].map((r) => r.status);
  globalThis.fetch = realFetch;
  assert.deepEqual(statuses, [409, 409, 409, 409, 409, 409]);
  assert.equal(calls.length, 0);
});

test("admin allows a call broadly: the rule goes to the org, then the local rules sync", async () => {
  await managedAs(true);
  const id = logCall("docker compose up -d", "would_deny");
  const calls = stubFetch((method, path) => (path.endsWith("/rules") ? [201, {}] : [200, BUNDLE(true)]));
  const res = await api("POST", `/api/calls/${id}/allow`, {
    mode: "broad",
    groupId: localGroupId(GIT),
    groupKey: `company-${GIT}`,
  });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { rules: ["Bash(docker compose *)"], synced: true });
  assert.deepEqual(
    calls.map((c) => [c.method, c.path]),
    [
      ["POST", `/rule-groups/${GIT}/rules`],
      ["POST", "/client/sync"],
    ]
  );
  assert.deepEqual(calls[0].body, {
    skill: "Bash",
    command: "docker compose *",
    comment: null,
    techstack_labels: [],
    allowed: true,
  });
});

test("several rules: a later one failing still syncs the ones already added", async () => {
  await managedAs(true);
  const id = logCall("whoami", "would_deny");
  let posts = 0;
  const calls = stubFetch((method, path) =>
    path.endsWith("/rules") ? (++posts === 1 ? [201, {}] : [500, { detail: "boom" }]) : [200, BUNDLE(true)]
  );
  const res = await api("POST", `/api/calls/${id}/allow`, { mode: "custom", rule: "Bash(whoami)\nBash(id)" });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 500);
  assert.equal(calls.at(-1)?.path, "/client/sync");
});

test("admin removes the org deny rule that blocks a call", async () => {
  await managedAs(true);
  const id = logCall("rm -rf build", "denied");
  const calls = stubFetch((method) =>
    method === "GET" ? [200, REMOTE([{ id: "remote-9", command: "rm -rf *", allowed: false }])] : [200, BUNDLE(true)]
  );
  const stale = await api("POST", `/api/calls/${id}/remove-deny`, { rule: "Bash(rm *)" });
  assert.equal(stale.status, 409);
  assert.equal(calls.length, 0);
  const res = await api("POST", `/api/calls/${id}/remove-deny`, { rule: "Bash(rm -rf *)" });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 200);
  assert.deepEqual(
    calls.map((c) => [c.method, c.path]),
    [
      ["GET", "/rule-groups"],
      ["DELETE", "/rules/remote-9"],
      ["POST", "/client/sync"],
    ]
  );
});

test("service 403 and an unreachable service pass through; a service 401 becomes 400", async () => {
  await managedAs(true);
  const add = () =>
    api("POST", "/api/rules", { effect: "allow", rule: "Bash(ls)", groupId: localGroupId(GIT), groupKey: `company-${GIT}` });
  stubFetch(() => [403, { detail: "Admin role required" }]);
  const forbidden = await add();
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await forbidden.json(), { error: "Server error 403: Admin role required" });

  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const down = await add();
  assert.equal(down.status, 400);
  assert.deepEqual(await down.json(), { error: "fetch failed" });

  m.setSetting("auth:token_url", "https://company.test/token");
  m.setSetting("auth:client_id", "gateway");
  stubFetch((method, path) =>
    path === "/token"
      ? [200, { access_token: "tok-2", refresh_token: "ref-2", expires_in: 3600 }]
      : [401, { detail: "Invalid token" }]
  );
  const rejected = await add();
  globalThis.fetch = realFetch;
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { error: "Server error 401: Invalid token" });
});

test("member: rule and group writes stay refused", async () => {
  await managedAs(false);
  const calls = stubFetch(() => [200, {}]);
  const res = await api("POST", "/api/rules", { effect: "allow", rule: "Bash(ls)", groupId: localGroupId(GIT) });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 403);
  assert.equal(calls.length, 0);
  m.logout();
});

test("admin allow with a note and tech stacks sends them to the org, stacks normalized", async () => {
  await managedAs(true);
  const id = logCall("docker compose ps", "would_deny");
  const calls = stubFetch((method, path) => (path.endsWith("/rules") ? [201, {}] : [200, BUNDLE(true)]));
  const res = await api("POST", `/api/calls/${id}/allow`, {
    mode: "broad",
    note: "why",
    techStacks: ["NPM", " npm ", "general"],
    groupId: localGroupId(GIT),
    groupKey: `company-${GIT}`,
  });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 200);
  assert.deepEqual(calls[0].body, {
    skill: "Bash",
    command: "docker compose *",
    comment: "why",
    techstack_labels: ["npm"],
    allowed: true,
  });
});

test("admin add with a note and tech stacks sends them to the org", async () => {
  await managedAs(true);
  const calls = stubFetch((method, path) => (path.endsWith("/rules") ? [201, { id: "r-new" }] : [200, BUNDLE(true)]));
  const res = await api("POST", "/api/rules", {
    effect: "allow",
    rule: "Bash(ls)",
    note: "n",
    techStacks: ["python"],
    groupId: localGroupId(GIT),
    groupKey: `company-${GIT}`,
  });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 201);
  assert.deepEqual(calls[0].body, { skill: "Bash", command: "ls", comment: "n", techstack_labels: ["python"], allowed: true });
});

test("sync maps the company's tech stacks onto local rules; none means all stacks", async () => {
  await managedAs(true);
  stubFetch(() => [
    200,
    {
      ...BUNDLE(true),
      rule_groups: [
        {
          id: GIT,
          title: "Git",
          subtitle: null,
          rules: [
            { skill: "Bash", command: "ls", comment: null, allowed: true, techstack_labels: ["NPM"] },
            { skill: "Bash", command: "pwd", comment: null, allowed: true, techstack_labels: [] },
          ],
        },
      ],
    },
  ]);
  await m.syncNow(true);
  globalThis.fetch = realFetch;
  assert.equal(m.listRules().find((r) => r.rule === "Bash(ls)")?.tech_stacks, '["npm"]');
  assert.equal(m.listRules().find((r) => r.rule === "Bash(pwd)")?.tech_stacks, null);
});

/** The company's git rule as the service returns it. */
const REMOTE_GIT = (approval_mode: string) => [
  {
    id: GIT,
    title: "Git",
    subtitle: null,
    rules: [
      {
        id: "remote-1",
        skill: "Bash",
        command: "git *",
        comment: "version control",
        techstack_labels: ["git"],
        allowed: true,
        approval_mode,
      },
    ],
  },
];

test("admin sets the approval mode of a new rule in the organization", async () => {
  await managedAs(true);
  const calls = stubFetch((_method, path) => (path.endsWith("/rules") ? [201, {}] : [200, BUNDLE(true)]));
  const res = await api("POST", "/api/rules", {
    effect: "allow",
    rule: "Bash(ls)",
    approval: "ask_developer_once",
    groupId: localGroupId(GIT),
    groupKey: `company-${GIT}`,
  });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 201);
  assert.equal(calls[0].body.approval_mode, "ask_developer_once");
});

test("admin changes the approval mode of an org rule; the rest of the rule stays", async () => {
  await managedAs(true);
  const calls = stubFetch((method) => [200, method === "GET" ? REMOTE_GIT("global") : BUNDLE(true)]);
  const res = await api("PATCH", `/api/rules/${localRuleId("Bash(git *)")}`, {
    ...ruleOf("Bash(git *)"),
    approval: "ask_developer",
  });
  globalThis.fetch = realFetch;
  assert.equal(res.status, 200);
  const put = calls.find((c) => c.method === "PUT")!;
  assert.equal(put.path, "/rules/remote-1");
  assert.deepEqual(put.body, {
    skill: "Bash",
    command: "git *",
    comment: "version control",
    techstack_labels: ["git"],
    allowed: true,
    approval_mode: "ask_developer",
  });
});

test("moving an org rule keeps its approval mode", async () => {
  await managedAs(true);
  const calls = stubFetch((method) => [200, method === "GET" ? REMOTE_GIT("ask_developer") : BUNDLE(true)]);
  await api("PATCH", `/api/rules/${localRuleId("Bash(git *)")}`, {
    ...ruleOf("Bash(git *)"),
    groupId: localGroupId(NODE),
    groupKey: `company-${NODE}`,
  });
  globalThis.fetch = realFetch;
  assert.equal(calls.find((c) => c.method === "PUT")!.body.approval_mode, "ask_developer");
});

test("a member approves calls and revokes approvals while the company manages the rules, but can't change modes", async () => {
  await managedAs(false);
  m.insertCall({
    sessionId: "s1",
    project: dir,
    toolName: "Bash",
    integration: "codex",
    toolUseId: "org-approve",
    toolInput: { command: "git push" },
    decision: "needs_approval",
    approval: { rules: ["Bash(git *)"], mode: "ask_developer_once" },
  });
  assert.equal((await api("POST", `/api/calls/${m.lastCallId()}/approve`)).status, 200);
  const list = (await (await api("GET", "/api/approvals")).json()) as Array<{ key: string; rule: string }>;
  assert.deepEqual(
    list.map((a) => a.rule),
    ["Bash(git *)"]
  );
  assert.equal((await api("DELETE", `/api/approvals/${list[0].key}`)).status, 200);
  const res = await api("PATCH", `/api/rules/${localRuleId("Bash(git *)")}`, {
    ...ruleOf("Bash(git *)"),
    approval: "ask_developer",
  });
  assert.equal(res.status, 403);
  m.logout();
});
