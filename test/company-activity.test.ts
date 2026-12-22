import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point the gateway at a throwaway database before any gateway module is loaded.
const dir = mkdtempSync(join(tmpdir(), "viewtower-test-"));
process.env.VIEWTOWER_GATEWAY_DIR = dir;
process.env.CLAUDE_CONFIG_DIR = join(dir, "claude"); // never the real ~/.claude
process.env.CODEX_HOME = join(dir, "codex"); // never the real ~/.codex or ~/.agents: syncs and logouts write Codex org content
process.env.XDG_CONFIG_HOME = join(dir, "config"); // never the real opencode plugin or opencode.json
process.env.HOME = process.env.USERPROFILE = dir;
process.env.VIEWTOWER_GATEWAY_SERVER = "https://company.test/";

type Modules = typeof import("../src/services/company/activity") &
  typeof import("../src/services/company/api") &
  typeof import("../src/storage/tables/settings") &
  typeof import("../src/storage/tables/tool-calls") &
  typeof import("../src/storage/database");

let m: Modules;
const realFetch = globalThis.fetch;

before(async () => {
  m = {
    ...(await import("../src/services/company/activity")),
    ...(await import("../src/services/company/api")),
    ...(await import("../src/storage/tables/settings")),
    ...(await import("../src/storage/tables/tool-calls")),
    ...(await import("../src/storage/database")),
  };
  m.storeTokens({ access_token: "tok", refresh_token: "ref", expires_in: 3600 }, "dev@company.test");
});

after(() => {
  globalThis.fetch = realFetch;
  m.closeDb();
  rmSync(dir, { recursive: true, force: true });
});

let bodies: Array<{ events: Array<Record<string, unknown>> }>;
let status: number;

beforeEach(() => {
  bodies = [];
  status = 200;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ accepted: 0 }), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  m.markAllActivitySynced();
});

const config = (approved: boolean, denied: boolean, rules = true) =>
  m.setSetting(
    "company:config",
    JSON.stringify({
      sync_approved_activities: approved,
      sync_denied_activities: denied,
      enable_traces: false,
      enable_github_pipeline: false,
      rules_enabled: rules,
    })
  );

let n = 0;
const identity = (toolUseId: string) => ({
  toolUseId,
  sessionId: "s1",
  project: "/p",
  toolName: "Bash",
  toolInput: { command: "cat .env" },
});
const finish = (toolUseId: string) =>
  m.completeCall({ ...identity(toolUseId), toolResult: "secret", resultTokens: 100, resultTokensAfter: 40, askPrompt: true });

/** A logged call; allowed calls finish (with result tokens) unless `running`, denied calls never run. */
function call(decision: "allowed" | "denied" | "would_deny", running = false) {
  const toolUseId = `t${++n}`;
  m.insertCall({ ...identity(toolUseId), decision });
  if (decision !== "denied" && !running) finish(toolUseId);
  return toolUseId;
}

test("only opted-in decisions are sent, without tool input", async () => {
  config(false, true);
  call("allowed");
  const denied = call("denied");
  const wouldDeny = call("would_deny");

  assert.equal(await m.uploadActivity(), 2);

  assert.equal(bodies.length, 1);
  assert.deepEqual(
    bodies[0].events.map((e) => [e.tool_use_id, e.decision, e.agent, e.tool_name]),
    [
      [denied, "denied", "claude", "Bash"],
      [wouldDeny, "would_deny", "claude", "Bash"],
    ]
  );
  assert.ok(!JSON.stringify(bodies).includes(".env"));
  assert.ok(!JSON.stringify(bodies).includes("secret"));
  // All three marked synced: nothing is sent again.
  assert.equal(await m.uploadActivity(), 0);
  assert.equal(bodies.length, 1);
});

test("a failed upload keeps the cursor, the next tick retries", async () => {
  config(true, true);
  const id = call("allowed");
  status = 500;
  await assert.rejects(m.uploadActivity(), /Server error 500/);
  status = 200;
  assert.equal(await m.uploadActivity(), 1);
  assert.equal(bodies.at(-1)!.events[0].tool_use_id, id);
});

test("a running call is sent once it finishes, with its result tokens; later calls don't wait", async () => {
  config(true, true);
  const running = call("allowed", true);
  const done = call("allowed");
  const denied = call("denied");

  assert.equal(await m.uploadActivity(), 2);
  assert.deepEqual(
    bodies[0].events.map((e) => [e.tool_use_id, e.original_result_tokens, e.actual_result_tokens]),
    [
      [done, 100, 40],
      [denied, null, null],
    ]
  );

  finish(running);
  assert.equal(await m.uploadActivity(), 1);
  assert.deepEqual(
    bodies[1].events.map((e) => [e.tool_use_id, e.original_result_tokens, e.actual_result_tokens]),
    [[running, 100, 40]]
  );
});

test("calls logged while logged out are stored as synced", async () => {
  config(true, true);
  m.deleteSettings("auth:refresh_token");
  try {
    call("allowed");
    call("denied");
  } finally {
    m.storeTokens({ access_token: "tok", refresh_token: "ref", expires_in: 3600 }, "dev@company.test");
  }
  assert.equal(await m.uploadActivity(), 0);
  assert.equal(bodies.length, 0);
});

test("a company without rules gets no activity, not even after turning rules on", async () => {
  config(true, true, false);
  call("allowed");
  call("denied");
  assert.equal(await m.uploadActivity(), 0);
  config(true, true);
  assert.equal(await m.uploadActivity(), 0);
  assert.equal(bodies.length, 0);
});

test("calls before the login are never sent", async () => {
  config(true, true);
  call("allowed");
  m.markAllActivitySynced(); // what login does
  assert.equal(await m.uploadActivity(), 0);
  assert.equal(bodies.length, 0);
});

test("denial details upload without the matched text; long values are cut to the server limits", async () => {
  config(false, true);
  m.insertCall({
    ...identity("d-script"),
    decision: "denied",
    found: { kind: "script", file: "scripts/analyze.py", value: "SECRET-LITERAL" },
  });
  m.insertCall({ ...identity("d-big"), decision: "denied", inspectError: "x".repeat(300) });
  m.insertCall({
    ...identity("d-search"),
    decision: "denied",
    found: { kind: "search", file: "f".repeat(1100), value: "y" },
  });

  assert.equal(await m.uploadActivity(), 3);
  const [script, big, search] = bodies[0].events;
  assert.deepEqual(
    [script.tool_use_id, script.inspect_error, script.found_kind, script.found_file],
    ["d-script", null, "script", "scripts/analyze.py"]
  );
  assert.ok(!("found_value" in script));
  assert.ok(!JSON.stringify(bodies).includes("SECRET-LITERAL"));
  assert.equal((big.inspect_error as string).length, 256);
  assert.equal(big.found_kind, null);
  assert.equal((search.found_file as string).length, 1024);
});

test("a cut through an emoji keeps whole characters, counted like the server (code points)", async () => {
  config(false, true);
  m.insertCall({
    ...identity("d-emoji"),
    decision: "denied",
    inspectError: "e".repeat(255) + "😀😀",
    found: { kind: "script", file: "a".repeat(1023) + "😀😀", value: "x" },
  });

  assert.equal(await m.uploadActivity(), 1);
  const [e] = bodies[0].events;
  assert.equal(e.inspect_error, "e".repeat(255) + "😀");
  assert.equal(e.found_file, "a".repeat(1023) + "😀");
});

test("a call that needed approval is sent as denied, only when denied calls are shared", async () => {
  const blocked = (integration: string) => {
    const toolUseId = `t${++n}`;
    const approval = { rules: ["Bash(x)"], mode: "ask_developer" as const };
    m.insertCall({ ...identity(toolUseId), integration, decision: "needs_approval", approval });
    return toolUseId;
  };
  config(true, false);
  blocked("codex");
  assert.equal(await m.uploadActivity(), 0);
  assert.equal(bodies.length, 0);

  config(false, true);
  const id = blocked("codex");
  assert.equal(await m.uploadActivity(), 1);
  assert.deepEqual([bodies[0].events[0].tool_use_id, bodies[0].events[0].decision], [id, "denied"]);
});

test("a call Claude is still prompting for is not sent as denied; approved, it is sent as allowed", async () => {
  config(true, true);
  const approval = { rules: ["Bash(x)"], mode: "ask_developer" as const };
  const approved = `t${++n}`;
  m.insertCall({ ...identity(approved), decision: "needs_approval", approval });
  assert.equal(await m.uploadActivity(), 0);
  finish(approved);
  assert.equal(await m.uploadActivity(), 1);
  assert.deepEqual([bodies[0].events[0].tool_use_id, bodies[0].events[0].decision], [approved, "allowed"]);

  const rejected = `t${++n}`;
  m.insertCall({ ...identity(rejected), decision: "needs_approval", approval });
  m.sql(`UPDATE tool_calls SET started_at = ? WHERE tool_use_id = ?`).run(
    new Date(Date.now() - 2 * 3_600_000).toISOString(),
    rejected
  );
  assert.equal(await m.uploadActivity(), 1);
  assert.deepEqual([bodies[1].events[0].tool_use_id, bodies[1].events[0].decision], [rejected, "denied"]);
});

test("a call is sent with the rule that decided it, also after a sync renumbered the rules", async () => {
  config(false, true);
  const { importRules } = await import("../src/services/tool-security/rule-files/rule-sets");
  const rules = (...deny: string[]) => importRules({ groups: [{ id: "g", title: "G", deny }] }, "replace");
  rules("Bash(git push)");
  const { id } = m.sql(`SELECT id FROM tool_rules`).get() as { id: number };
  m.insertCall({ ...identity(`t${++n}`), decision: "denied", ruleId: id });
  rules("Bash(ls)", "Bash(git push)");
  assert.equal(await m.uploadActivity(), 1);
  assert.equal(bodies[0].events[0].rule, "Bash(git push)");
});
