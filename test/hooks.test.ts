import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// End to end: run the real hook command with JSON on stdin, as Claude Code does.
const dir = mkdtempSync(join(tmpdir(), "viewtower-hooks-"));
const cli = join(__dirname, "..", "src", "main.ts");

function hook(phase: string, input: unknown, mode = "enforce"): Record<string, unknown> {
  const r = spawnSync(process.execPath, ["--import", "tsx", cli, "hook", phase, "--agent", "claude"], {
    input: JSON.stringify(input),
    env: { ...process.env, VIEWTOWER_GATEWAY_DIR: dir, VIEWTOWER_GATEWAY_MODE: mode },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout || "{}");
}

const base = { session_id: "s1", prompt_id: "p1", cwd: dir, transcript_path: join(dir, "none.jsonl") };

test("PostToolUse replaces a noisy Bash result in the tool's own shape", () => {
  const stdout = "\x1b[32mok\x1b[0m\n" + Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
  const out = hook("post", {
    ...base,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_use_id: "tu1",
    tool_input: { command: "x" },
    tool_response: { stdout, stderr: "", interrupted: false, isImage: false },
    duration_ms: 12,
  });
  const hso = out.hookSpecificOutput as { hookEventName: string; updatedToolOutput: { stdout: string; interrupted: boolean } };
  assert.equal(hso.hookEventName, "PostToolUse");
  assert.equal(hso.updatedToolOutput.interrupted, false);
  assert.ok(!hso.updatedToolOutput.stdout.includes("\x1b"));
  assert.match(hso.updatedToolOutput.stdout, /Output shortened/);
});

test("mode off does nothing: no block, no shortening, no trace, nothing recorded", () => {
  const project = mkdtempSync(join(tmpdir(), "viewtower-hooks-off-"));
  const off = { ...base, session_id: "off", cwd: project };
  const noisy = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
  assert.deepEqual(
    hook(
      "pre",
      { ...off, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "o1", tool_input: { command: "rm -rf /" } },
      "off"
    ),
    {}
  );
  assert.deepEqual(
    hook(
      "post",
      {
        ...off,
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_use_id: "o1",
        tool_input: { command: "x" },
        tool_response: { stdout: noisy },
      },
      "off"
    ),
    {}
  );
  hook(
    "post",
    {
      ...off,
      hook_event_name: "PostToolUse",
      tool_name: "Write",
      tool_use_id: "o2",
      tool_input: { file_path: join(project, "a.ts"), content: "x" },
      tool_response: {},
    },
    "off"
  );
  hook("prompt", { ...off, hook_event_name: "UserPromptSubmit", prompt: "hello" }, "off");

  assert.throws(() => readdirSync(join(project, ".viewtower")));
  const db = new DatabaseSync(join(dir, "gateway.sqlite"));
  try {
    assert.equal((db.prepare("SELECT count(*) AS n FROM tool_calls WHERE session_id = 'off'").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT count(*) AS n FROM prompts WHERE session_id = 'off'").get() as { n: number }).n, 0);
  } finally {
    db.close();
  }
});

test("PostToolUse leaves small, clean results alone", () => {
  const out = hook("post", {
    ...base,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_use_id: "tu2",
    tool_input: { command: "pwd" },
    tool_response: { stdout: "/home/me", stderr: "", interrupted: false, isImage: false },
  });
  assert.deepEqual(out, {});
});

test("PostToolUse traces what the agent wrote into the project's .viewtower folder", () => {
  const project = mkdtempSync(join(tmpdir(), "viewtower-hooks-project-"));
  hook("post", {
    ...base,
    cwd: project,
    hook_event_name: "PostToolUse",
    tool_name: "Edit",
    tool_use_id: "tu-trace",
    tool_input: { file_path: join(project, "a.ts"), old_string: "let x = 1;", new_string: "let x = 2;" },
    tool_response: {},
  });
  const traces = join(project, ".viewtower", "traces");
  const [file] = readdirSync(traces);
  assert.match(file, /_s1\.jsonl$/);
  const [session, change] = readFileSync(join(traces, file), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(session.kind, "session");
  assert.deepEqual([change.tool, change.path, change.seg.length], ["Edit", "a.ts", 1]);
});

test("PostToolUseFailure completes the call with its tokens, without replacing the output", () => {
  const call = { ...base, tool_name: "Bash", tool_use_id: "tu-fail", tool_input: { command: "npm test" } };
  hook("pre", { ...call, hook_event_name: "PreToolUse" });
  const error = "Exit code 1\n" + Array.from({ length: 200 }, (_, i) => `ok ${i + 1} - test ${i}`).join("\n");
  assert.deepEqual(hook("post", { ...call, hook_event_name: "PostToolUseFailure", error, is_interrupt: false }), {});

  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(join(dir, "gateway.sqlite"));
  const row = db
    .prepare("SELECT completed_at, result_tokens, result_tokens_after FROM tool_calls WHERE tool_use_id = ?")
    .get("tu-fail")!;
  db.close();
  assert.ok(row.completed_at);
  assert.ok(Number(row.result_tokens) > 0);
  assert.equal(row.result_tokens_after, row.result_tokens);
});

test("PreToolUse still denies by rule in enforce mode", () => {
  const out = hook("pre", {
    ...base,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_use_id: "tu3",
    tool_input: { command: "rm -rf x" },
  });
  assert.equal((out.hookSpecificOutput as { permissionDecision: string }).permissionDecision, "deny");
});

test("session hook runs without output", () => {
  assert.deepEqual(hook("session", { session_id: "s1", hook_event_name: "PreCompact" }), {});
});

test("Claude prompt hook records prompts without a tool call and links calls missing prompt_id", () => {
  const input = { session_id: "prompt-session", cwd: dir, hook_event_name: "UserPromptSubmit", prompt: "say hello" };
  assert.deepEqual(hook("prompt", input), {});
  assert.deepEqual(
    hook("pre", {
      session_id: "prompt-session",
      cwd: dir,
      hook_event_name: "PreToolUse",
      tool_use_id: "prompt-linked-call",
      tool_name: "Bash",
      tool_input: { command: "git status" },
    }),
    {}
  );
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(join(dir, "gateway.sqlite"));
  const prompt = db.prepare("SELECT prompt_id, text, integration FROM prompts WHERE session_id = ?").get("prompt-session")!;
  assert.equal(prompt.text, "say hello");
  assert.equal(prompt.integration, "claude");
  assert.equal(
    db.prepare("SELECT prompt_id FROM tool_calls WHERE tool_use_id = ?").get("prompt-linked-call")!.prompt_id,
    prompt.prompt_id
  );
  db.close();
});
