import "./fixtures/isolate"; // before the gateway modules: never the real database or agent settings
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { evaluate, type Rule } from "../src/services/tool-security/matching/engine";
import { parseRuleFile } from "../src/services/tool-security/rule-files/rule-file";
import { exportRules, formatRuleFile, importRules } from "../src/services/tool-security/rule-files/rule-sets";
import { checkToolSecurity } from "../src/services/tool-security";
import { addRule, listRules } from "../src/services/tool-security/rules";
import { allowOptions } from "../src/services/tool-security/allow-call";
import { afterToolCall, beforeToolCall } from "../src/services/gateway";
import { setMode } from "../src/services/settings";
import { closeDb, sql } from "../src/storage/database";
import { getCall, lastCallId } from "../src/storage/tables/tool-calls";
import { deleteAllRules } from "../src/storage/tables/tool-rules";
import { addPass, approvalKey, listApprovals, saveApproval } from "../src/storage/tables/rule-approvals";
import { startDashboard, type Dashboard } from "../src/dashboard/server";
import type { ApprovalMode } from "../src/entities/tool-call";

const dir = process.env.VIEWTOWER_GATEWAY_DIR!;
let dashboard: Dashboard;

before(async () => {
  dashboard = await startDashboard({ port: 0, token: "t", pollMs: 1000 });
});
after(async () => {
  await dashboard.close();
  closeDb();
});
beforeEach(() => {
  deleteAllRules();
  sql(`DELETE FROM rule_approvals`).run();
  sql(`DELETE FROM approval_passes`).run();
  setMode("enforce");
});

const allow = (rule: string, approval: ApprovalMode = "global") => addRule("allow", rule, null, "test", null, null, approval);
let n = 0;
const call = (command: string, integration = "codex") => ({
  integration,
  toolUseId: `call-${++n}`,
  toolName: "Bash",
  toolInput: { command } as unknown,
  cwd: dir,
  sessionId: "s1",
});
const check = (command: string, mode: "enforce" | "monitor" = "enforce") => checkToolSecurity(call(command), mode);

// ---------- rule files ----------
const file = (rules: object) => ({ groups: [{ id: "g", title: "G", ...rules }] });

test("rule file: approval on allow rules is read, missing means global", () => {
  const [group] = parseRuleFile(
    file({
      allow: [{ rule: "Bash(a)", approval: "ask_developer" }, { rule: "Bash(b)", approval: "ask_developer_once" }, "Bash(c)"],
    })
  );
  assert.deepEqual(
    group.rules.map((r) => r.approval),
    ["ask_developer", "ask_developer_once", "global"]
  );
});

test("rule file: approval on a deny rule or with an unknown value is a problem", () => {
  assert.throws(() => parseRuleFile(file({ deny: [{ rule: "Bash(a)", approval: "ask_developer" }] })), /deny\[0\]: "approval"/);
  assert.throws(() => parseRuleFile(file({ allow: [{ rule: "Bash(a)", approval: "foo" }] })), /allow\[0\]: "approval"/);
  assert.throws(() => parseRuleFile(file({ allow: [{ rule: "Bash(a)", approval: null }] })), /allow\[0\]: "approval"/);
});

test("rule file: a repeated allow rule keeps the strictest approval", () => {
  const allowed = [
    { rule: "Bash(a)" },
    { rule: "Bash(a)", approval: "ask_developer" },
    { rule: "Bash(a)", approval: "ask_developer_once" },
  ];
  const rules = parseRuleFile(file({ allow: allowed }))[0].rules;
  assert.deepEqual(
    rules.map((r) => r.approval),
    ["ask_developer"]
  );
});

test("rule file: export and import keep the approval mode", () => {
  importRules(file({ allow: [{ rule: "Bash(a)", approval: "ask_developer_once" }, { rule: "Bash(b)" }] }), "replace");
  const text = formatRuleFile(exportRules());
  assert.match(text, /\{ "rule": "Bash\(a\)", "approval": "ask_developer_once" \}/);
  assert.match(text, /\{ "rule": "Bash\(b\)" \}/);
  importRules(JSON.parse(text), "replace");
  assert.deepEqual(
    listRules().map((r) => [r.rule, r.approval]),
    [
      ["Bash(a)", "ask_developer_once"],
      ["Bash(b)", "global"],
    ]
  );
});

// ---------- engine ----------
const rule = (id: number, text: string, approval?: ApprovalMode, effect: "allow" | "deny" = "allow"): Rule => ({
  id,
  effect,
  rule: text,
  note: null,
  approval,
});
const verdict = (rules: Rule[], command = "git push") =>
  evaluate({ toolName: "Bash", toolInput: { command }, cwd: dir, home: dir }, rules);

test("engine: deny > ask_developer > ask_developer_once > allow", () => {
  const plain = rule(1, "Bash(git *)");
  const once = rule(2, "Bash(git p*)", "ask_developer_once");
  const always = rule(3, "Bash(git push)", "ask_developer");
  const deny = rule(4, "Bash(git push*)", undefined, "deny");
  assert.equal(verdict([plain]).decision, "allow");
  const askOnce = verdict([plain, once]);
  assert.ok(askOnce.decision === "ask");
  assert.deepEqual([askOnce.rules[0].id, askOnce.mode], [2, "ask_developer_once"]);
  const ask = verdict([plain, once, always]);
  assert.ok(ask.decision === "ask");
  assert.deepEqual([ask.rules[0].id, ask.mode], [3, "ask_developer"]);
  assert.equal(verdict([plain, once, always, deny]).decision, "deny");
});

test("engine: one part of a chain asks for the whole call; an unlisted part still denies it", () => {
  const rules = [rule(1, "Bash(ls)"), rule(2, "Bash(git *)", "ask_developer_once"), rule(3, "Bash(npm *)", "ask_developer")];
  const chain = verdict(rules, "ls && git push && npm publish");
  assert.ok(chain.decision === "ask");
  assert.equal(chain.rules[0].id, 3);
  assert.equal(verdict(rules, "ls").decision, "allow");
  assert.equal(verdict(rules, "git push && whoami").decision, "deny");
});

test("engine: a patch over several files asks when one file needs approval, and deny still wins", () => {
  const patch = (rules: Rule[]) =>
    evaluate(
      { toolName: "MultiEdit", toolInput: { file_paths: [join(dir, "a.ts"), join(dir, "b.sql")] }, cwd: dir, home: dir },
      rules
    );
  const rules = [rule(1, "FileEdit({cwd}/**)"), rule(2, "FileEdit(**/*.sql)", "ask_developer")];
  const v = patch(rules);
  assert.ok(v.decision === "ask");
  assert.equal(v.rules[0].id, 2);
  assert.equal(patch([...rules, rule(3, "FileEdit(**/*.ts)", undefined, "deny")]).decision, "deny");
});

// ---------- saved approvals and passes ----------
test("a saved approval turns an ask-once rule into a plain allow; an edited rule or mode asks again", () => {
  allow("Bash(git push)", "ask_developer_once");
  assert.equal(check("git push").decision, "needs_approval");
  saveApproval("Bash(git push)", "ask_developer_once");
  saveApproval("Bash(git push)", "ask_developer_once"); // idempotent
  assert.equal(listApprovals().length, 1);
  assert.equal(check("git push").decision, "allowed");

  const key = approvalKey("Bash(git push)", "ask_developer_once");
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.notEqual(key, approvalKey("Bash(git push *)", "ask_developer_once"));
  assert.notEqual(key, approvalKey("Bash(git push)", "ask_developer"));

  deleteAllRules();
  allow("Bash(git push)", "ask_developer");
  assert.equal(check("git push").decision, "needs_approval");
  deleteAllRules();
  allow("Bash(git push*)", "ask_developer_once");
  assert.equal(check("git push").decision, "needs_approval");
});

const inMinutes = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

test("a pass lets exactly one identical call through", () => {
  allow("Bash(git push*)", "ask_developer");
  addPass({ ...call(""), toolInput: { timeout: 5, command: "git push" } }, ["Bash(git push*)"], inMinutes(10));
  assert.equal(check("git push").decision, "needs_approval", "another input");
  addPass({ ...call(""), toolInput: { command: "git push" } }, ["Bash(git push*)"], inMinutes(10));
  assert.equal(check("git push origin").decision, "needs_approval");
  assert.equal(check("git push").decision, "allowed");
  assert.equal(check("git push").decision, "needs_approval");
  // The key order of the input does not matter.
  const reordered = { ...call(""), toolInput: { command: "git push", timeout: 5 } };
  assert.equal(checkToolSecurity(reordered, "enforce").decision, "allowed");
});

test("a pass does not count in another project, session or agent", () => {
  allow("Bash(git push)", "ask_developer");
  const approved = call("git push");
  addPass(approved, ["Bash(git push)"], inMinutes(10));
  for (const other of [{ cwd: join(dir, "other") }, { sessionId: "s2" }, { integration: "opencode" }])
    assert.equal(checkToolSecurity({ ...approved, ...other }, "enforce").decision, "needs_approval", JSON.stringify(other));
  assert.equal(checkToolSecurity(approved, "enforce").decision, "allowed");
});

test("a chain lists every ask-once rule, and one approval in the agent's prompt saves them all", () => {
  allow("Bash(git *)", "ask_developer_once");
  allow("Bash(git push)", "ask_developer_once");
  allow("Bash(npm publish)", "ask_developer_once");
  const c = call("git push && npm publish", "claude");
  const reason = beforeToolCall(c, { askPrompt: true }).ask!;
  for (const r of ["Bash(git *)", "Bash(git push)", "Bash(npm publish)"]) assert.ok(reason.includes(`"${r}"`), reason);
  afterToolCall(c, { response: "ok" }, { askPrompt: true });
  assert.equal(listApprovals().length, 3);
  assert.deepEqual(beforeToolCall(call("git push && npm publish", "claude"), { askPrompt: true }), {});
});

test("an expired pass, or one given for another rule, does not count", () => {
  allow("Bash(git push)", "ask_developer");
  addPass({ ...call(""), toolInput: { command: "git push" } }, ["Bash(git push)"], inMinutes(-1));
  assert.equal(check("git push").decision, "needs_approval");
  addPass({ ...call(""), toolInput: { command: "git push" } }, ["Bash(git *)"], inMinutes(10));
  assert.equal(check("git push").decision, "needs_approval");
});

test("monitor mode: an ask rule never prompts or blocks", () => {
  allow("Bash(git push)", "ask_developer");
  addPass({ ...call(""), toolInput: { command: "git push" } }, ["Bash(git push)"], inMinutes(10));
  setMode("monitor");
  assert.deepEqual(beforeToolCall(call("git push"), { askPrompt: true }), {});
  assert.equal(getCall(lastCallId())!.decision, "allowed");
  assert.equal(check("git push", "enforce").decision, "allowed", "monitor mode did not use up the pass");
});

test("a call that needs approval is not offered an allow rule", () => {
  allow("Bash(git push)", "ask_developer");
  assert.equal(allowOptions(call("git push")).state, "allowed");
});

test("the approval saved after a prompt is for the rule that asked, even when a sync renumbered the rules", () => {
  allow("Bash(git push)", "ask_developer_once");
  const c = call("git push", "claude");
  assert.match(beforeToolCall(c, { askPrompt: true }).ask!, /Rule "Bash\(git push\)" requires developer approval/);
  deleteAllRules();
  allow("Bash(npm publish)", "ask_developer_once"); // may reuse the id
  afterToolCall(c, { response: "ok" }, { askPrompt: true });
  assert.deepEqual(
    listApprovals().map((a) => a.rule),
    ["Bash(git push)"]
  );
});

// ---------- hooks, end to end ----------
function hook(phase: string, agent: string, input: object): Record<string, any> {
  const r = spawnSync(
    process.execPath,
    ["--import", "tsx", join(__dirname, "..", "src", "main.ts"), "hook", phase, "--agent", agent],
    { input: JSON.stringify(input), env: { ...process.env, VIEWTOWER_GATEWAY_MODE: "enforce" }, encoding: "utf8" }
  );
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout || "{}");
}
const payload = (id: string, extra: object = {}) => ({
  session_id: "s1",
  cwd: dir,
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_use_id: id,
  tool_input: { command: "git push" },
  ...extra,
});
const rowOf = (toolUseId: string) => sql(`SELECT * FROM tool_calls WHERE tool_use_id = ?`).get(toolUseId)!;

test("Claude Code: an ask-once rule prompts, the completed call saves the approval", () => {
  allow("Bash(git push)", "ask_developer_once");
  assert.deepEqual(hook("pre", "claude", payload("cc1")).hookSpecificOutput, {
    hookEventName: "PreToolUse",
    permissionDecision: "ask",
    permissionDecisionReason: 'Rule "Bash(git push)" requires developer approval.',
  });
  assert.deepEqual([rowOf("cc1").decision, rowOf("cc1").approval], ["needs_approval", "ask_developer_once"]);
  assert.equal(listApprovals().length, 0);

  hook("post", "claude", payload("cc1", { hook_event_name: "PostToolUse", tool_response: { stdout: "ok" } }));
  assert.equal(rowOf("cc1").decision, "allowed");
  assert.equal(listApprovals().length, 1);
  assert.deepEqual(hook("pre", "claude", payload("cc2")), {});
});

test("Claude Code: an ask-every-time rule prompts again after an approved (even failed) call", () => {
  allow("Bash(git push)", "ask_developer");
  hook("pre", "claude", payload("ce1"));
  hook("post", "claude", payload("ce1", { hook_event_name: "PostToolUseFailure", error: "exit 1" }));
  assert.equal(rowOf("ce1").decision, "allowed");
  assert.equal(listApprovals().length, 0);
  assert.equal(hook("pre", "claude", payload("ce2")).hookSpecificOutput.permissionDecision, "ask");
});

for (const agent of ["codex", "opencode"]) {
  test(`${agent}: an ask rule denies the call and points to the dashboard`, () => {
    allow("Bash(git push)", "ask_developer");
    const out = hook("pre", agent, payload("x1")).hookSpecificOutput;
    assert.equal(out.permissionDecision, "deny");
    assert.match(out.permissionDecisionReason, /developer approval/);
    assert.ok(out.permissionDecisionReason.includes(`http://127.0.0.1:${dashboard.port}/#calls`));
    assert.match(out.permissionDecisionReason, /retry/);
    const row = rowOf(`${agent}:s1:x1`);
    assert.deepEqual([row.decision, row.approval], ["needs_approval", "ask_developer"]);
  });
}

// ---------- dashboard ----------
test("the approval link points to the dashboard started last, and no longer when it stopped", async (t) => {
  allow("Bash(git push)", "ask_developer");
  const link = () => /http:\S+/.exec(check("git push").message!)![0];
  const other = await startDashboard({ port: 0, token: "t", pollMs: 1000 });
  t.after(() => other.close());
  assert.equal(link(), `http://127.0.0.1:${other.port}/#calls`);
  await other.close();
  // The default port, or the other dashboard of this file once it took over.
  assert.ok(
    [4717, dashboard.port].some((port) => link() === `http://127.0.0.1:${port}/#calls`),
    link()
  );
});

test("a running dashboard takes the approval link over from one that died", async (t) => {
  const { setSetting, getSetting } = await import("../src/storage/tables/settings");
  const other = await startDashboard({ port: 0, token: "t", pollMs: 20 });
  t.after(() => other.close());
  const dead = await startDashboard({ port: 0, token: "t", pollMs: 1000 });
  await dead.close();
  setSetting("dashboard:port", String(dead.port)); // as after kill -9
  for (let i = 0; i < 100 && getSetting("dashboard:port") === String(dead.port); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok([other.port, dashboard.port].map(String).includes(getSetting("dashboard:port")!));
});

test("approving a call updates the other open dashboard pages", async () => {
  const stop = new AbortController();
  const timeout = setTimeout(() => stop.abort(), 5000);
  const stream = await fetch(`http://127.0.0.1:${dashboard.port}/api/stream?token=t`, { signal: stop.signal });
  allow("Bash(git push)", "ask_developer");
  beforeToolCall(call("git push"));
  const id = lastCallId();
  let text = "";
  try {
    for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      if (/"approvedAt":"/.test(text)) break;
      // Approve only once the page shows the call as waiting.
      if (text.includes(`"id":${id},`)) void api("POST", `/api/calls/${id}/approve`);
    }
  } catch {
    // aborted: the approval never arrived
  }
  clearTimeout(timeout);
  stop.abort();
  assert.match(text, /"approvedAt":"/);
});

for (const agent of ["codex", "opencode"]) {
  test(`${agent}: a result reported for a blocked call does not approve it`, () => {
    allow("Bash(git push)", "ask_developer_once");
    hook("pre", agent, payload("b1"));
    hook("post", agent, payload("b1", { hook_event_name: "PostToolUse", tool_response: { stdout: "ok" } }));
    assert.equal(rowOf(`${agent}:s1:b1`).decision, "needs_approval");
    assert.equal(listApprovals().length, 0);
    assert.equal(hook("pre", agent, payload("b2")).hookSpecificOutput.permissionDecision, "deny");
  });
}

test("a call keeps the rule that decided it when a sync renumbers the rules", async () => {
  const rules = (...deny: string[]) => importRules(file({ deny }), "replace");
  rules("Bash(git push)");
  beforeToolCall(call("git push"));
  const id = lastCallId();
  const reason = async () => (await api("GET", `/api/calls/${id}`)).body.reason;
  rules("Bash(ls)", "Bash(git push)");
  let r = await reason();
  assert.deepEqual([r.rule, r.effect, r.deleted], ["Bash(git push)", "deny", false]);
  rules("Bash(ls)");
  r = await reason();
  assert.deepEqual([r.rule, r.deleted], ["Bash(git push)", true]);
});

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${dashboard.port}${path}`, {
    method,
    headers: { "X-Gateway-Token": "t", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};

test("dashboard: approving an ask-once call saves the approval, which can be listed and revoked", async () => {
  allow("Bash(git push)", "ask_developer_once");
  assert.ok(beforeToolCall(call("git push")).block);
  const id = lastCallId();
  assert.deepEqual((await api("GET", `/api/calls/${id}`)).body.approval, {
    rules: ["Bash(git push)"],
    mode: "ask_developer_once",
    approvedAt: null,
    inAgent: false,
  });
  assert.equal((await api("POST", `/api/calls/${id}/approve`)).status, 200);
  assert.deepEqual(beforeToolCall(call("git push")), {});

  const { body } = await api("GET", "/api/approvals");
  assert.equal(body.length, 1);
  assert.deepEqual([body[0].rule, body[0].mode], ["Bash(git push)", "ask_developer_once"]);
  assert.ok(Date.parse(body[0].approved_at));
  assert.equal((await api("DELETE", `/api/approvals/${body[0].key}`)).status, 200);
  assert.equal((await api("DELETE", `/api/approvals/${body[0].key}`)).status, 404);
  assert.ok(beforeToolCall(call("git push")).block);
});

test("dashboard: approving an ask-every-time call lets the retry through once", async () => {
  allow("Bash(git push)", "ask_developer");
  assert.ok(beforeToolCall(call("git push")).block);
  assert.equal((await api("POST", `/api/calls/${lastCallId()}/approve`)).status, 200);
  assert.deepEqual((await api("GET", "/api/approvals")).body, []);
  const pass = sql(`SELECT expires_at FROM approval_passes`).get() as { expires_at: string };
  const minutes = (Date.parse(pass.expires_at) - Date.now()) / 60_000;
  assert.ok(minutes > 9 && minutes <= 10, `${minutes}`);
  assert.deepEqual(beforeToolCall(call("git push")), {});
  assert.ok(beforeToolCall(call("git push")).block);
});

test("dashboard: approving a chain saves every ask-once rule it lists", async () => {
  allow("Bash(git push)", "ask_developer_once");
  allow("Bash(npm publish)", "ask_developer_once");
  assert.match(beforeToolCall(call("git push && npm publish")).block!, /"Bash\(git push\)", "Bash\(npm publish\)"/);
  assert.equal((await api("POST", `/api/calls/${lastCallId()}/approve`)).status, 200);
  assert.deepEqual(beforeToolCall(call("git push && npm publish")), {});
});

test("dashboard: a call is approved once; a repeat gives no second pass", async () => {
  allow("Bash(git push)", "ask_developer");
  beforeToolCall(call("git push"));
  const id = lastCallId();
  assert.ok((await api("POST", `/api/calls/${id}/approve`)).body.approval.approvedAt);
  assert.deepEqual(beforeToolCall(call("git push")), {});
  assert.equal((await api("POST", `/api/calls/${id}/approve`)).status, 409);
  assert.ok(beforeToolCall(call("git push")).block);
});

test("dashboard: a call Claude Code prompts for cannot be approved there", async () => {
  allow("Bash(git push)", "ask_developer");
  beforeToolCall(call("git push", "claude"), { askPrompt: true });
  const id = lastCallId();
  assert.equal((await api("GET", `/api/calls/${id}`)).body.approval.inAgent, true);
  assert.equal((await api("POST", `/api/calls/${id}/approve`)).status, 409);
  assert.equal(sql(`SELECT COUNT(*) AS n FROM approval_passes`).get()!.n, 0);
});

test("dashboard: only calls waiting for approval can be approved", async () => {
  allow("Bash(git push)");
  beforeToolCall(call("git push"));
  assert.equal((await api("POST", `/api/calls/${lastCallId()}/approve`)).status, 409);
  assert.equal((await api("POST", `/api/calls/999999/approve`)).status, 404);
});

test("dashboard: the approval mode is set when adding a rule and can be changed, for allow rules only", async () => {
  const added = await api("POST", "/api/rules", { effect: "allow", rule: "Bash(git push)", approval: "ask_developer" });
  assert.equal(added.status, 201);
  const mode = () => listRules().find((r) => r.id === added.body.id)!.approval;
  assert.equal(mode(), "ask_developer");
  assert.equal((await api("PATCH", `/api/rules/${added.body.id}`, { approval: "ask_developer_once" })).status, 200);
  assert.equal(mode(), "ask_developer_once");
  assert.equal((await api("PATCH", `/api/rules/${added.body.id}`, { approval: "foo" })).status, 400);
  assert.equal(mode(), "ask_developer_once");

  assert.equal((await api("POST", "/api/rules", { effect: "allow", rule: "Bash(x)", approval: "foo" })).status, 400);
  assert.equal((await api("POST", "/api/rules", { effect: "deny", rule: "Bash(x)", approval: "ask_developer" })).status, 400);
  const deny = await api("POST", "/api/rules", { effect: "deny", rule: "Bash(x)", approval: "global" });
  assert.equal(deny.status, 201);
  assert.equal((await api("PATCH", `/api/rules/${deny.body.id}`, { approval: "ask_developer" })).status, 400);
  assert.equal((await api("PATCH", `/api/rules/999999`, { approval: "global" })).status, 404);
});

test("dashboard: testing a call shows that it asks, without using up a pass", async () => {
  allow("Bash(git push)", "ask_developer");
  addPass({ ...call(""), toolInput: { command: "git push" } }, ["Bash(git push)"], inMinutes(10));
  const { body } = await api("POST", "/api/rules/test", { call: "Bash(git push)" });
  assert.deepEqual([body.decision, body.approval, body.rule.rule], ["ask", "ask_developer", "Bash(git push)"]);
  assert.equal(check("git push").decision, "allowed");
});
