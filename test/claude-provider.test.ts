import "./fixtures/isolate"; // before the gateway modules: never the real ~/.claude
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeClaudeProvider } from "../src/integrations/claude/provider";
import { installHooks, uninstallHooks } from "../src/integrations/claude/settings";
import { deleteSettings } from "../src/storage/tables/settings";
import type { OrgProvider } from "../src/services/company/sync";

const P: OrgProvider = {
  base_url: "https://openrouter.ai/api",
  models: [
    { model: "meta/muse-ember-1.1:free", label: "Muse Ember 1.1" },
    { model: "x/other:free", label: "Other" },
  ],
  default_model: "meta/muse-ember-1.1:free",
  api_key: "sk-or-abcdefgh",
  key_source: "global",
};
const temp = () => join(mkdtempSync(join(tmpdir(), "viewtower-claude-provider-")), "settings.json");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

beforeEach(() => deleteSettings("provider:prior:"));

test("applying sets env, model and picker, and keeps unrelated env keys and hooks", () => {
  const path = temp();
  const hooks = { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "x" }] }] };
  writeFileSync(path, JSON.stringify({ hooks, env: { FOO: "1" } }));
  writeClaudeProvider(P, path);
  const s = read(path);
  assert.deepEqual(s.hooks, hooks);
  assert.deepEqual(s.env, {
    FOO: "1",
    ANTHROPIC_BASE_URL: P.base_url,
    ANTHROPIC_AUTH_TOKEN: P.api_key,
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_DEFAULT_OPUS_MODEL: P.default_model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: P.default_model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: P.default_model,
  });
  assert.equal(s.model, P.default_model);
  assert.deepEqual(s.modelPicker, {
    options: [
      { model: "meta/muse-ember-1.1:free", label: "Muse Ember 1.1" },
      { model: "x/other:free", label: "Other" },
    ],
    replaceBuiltInOptions: true,
  });
});

test("removal restores previous values; values absent before are deleted, empty env goes", () => {
  const path = temp();
  writeFileSync(path, JSON.stringify({ model: "opus", env: { ANTHROPIC_BASE_URL: "https://mine.example" } }));
  writeClaudeProvider(P, path);
  writeClaudeProvider(null, path);
  assert.deepEqual(read(path), { model: "opus", env: { ANTHROPIC_BASE_URL: "https://mine.example" } });

  const bare = temp();
  writeFileSync(bare, JSON.stringify({ theme: "dark" }));
  writeClaudeProvider(P, bare);
  writeClaudeProvider(null, bare);
  assert.deepEqual(read(bare), { theme: "dark" });
});

test("re-applying a changed provider keeps the original prior, not our values", () => {
  const path = temp();
  writeFileSync(path, JSON.stringify({ model: "opus" }));
  writeClaudeProvider(P, path);
  writeClaudeProvider({ ...P, base_url: "https://other.example/api", default_model: "x/other:free" }, path);
  assert.equal(read(path).env.ANTHROPIC_BASE_URL, "https://other.example/api");
  assert.equal(read(path).model, "x/other:free");
  writeClaudeProvider(null, path);
  assert.deepEqual(read(path), { model: "opus" });
});

test("nothing is written when unchanged, or when there is nothing to remove", () => {
  const path = temp();
  writeClaudeProvider(null, path);
  assert.throws(() => statSync(path)); // no file created
  writeFileSync(path, JSON.stringify({ a: 1 }));
  writeClaudeProvider(P, path);
  const before = statSync(path).mtimeMs;
  const text = readFileSync(path, "utf8");
  writeClaudeProvider(P, path);
  assert.equal(readFileSync(path, "utf8"), text);
  assert.equal(statSync(path).mtimeMs, before);
  const other = temp();
  writeFileSync(other, JSON.stringify({ a: 1 }));
  writeClaudeProvider(null, other); // no prior: untouched
  assert.deepEqual(read(other), { a: 1 });
});

test("no backup ever holds the company's key; the settings file is readable by its owner only", () => {
  const path = temp();
  writeFileSync(path, JSON.stringify({ model: "opus" }), { mode: 0o644 });
  writeClaudeProvider(P, path);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  installHooks({ path }); // rewrites the file while the key is in it
  writeClaudeProvider({ ...P, api_key: "sk-new-12345678" }, path);
  uninstallHooks({ path });
  writeClaudeProvider(null, path);
  const backups = readdirSync(dirname(path)).filter((f) => f.includes(".bak-"));
  assert.equal(backups.length, 1); // the developer's own file, from before the provider
  assert.deepEqual(read(join(dirname(path), backups[0])), { model: "opus" });
  assert.deepEqual(read(path), { model: "opus" });
});

test("a settings file deleted while the provider was active leaves no stale values behind", () => {
  const path = temp();
  writeFileSync(path, JSON.stringify({ model: "old" }));
  writeClaudeProvider(P, path);
  rmSync(path);
  writeClaudeProvider(null, path);
  writeFileSync(path, JSON.stringify({ model: "new" }));
  writeClaudeProvider(P, path);
  writeClaudeProvider(null, path);
  assert.equal(read(path).model, "new");
});
