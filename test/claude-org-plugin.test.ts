import "./fixtures/isolate"; // before the gateway modules: never the real ~/.viewtower or ~/.claude
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerOrgPlugin, removeOrgPlugin, writeOrgPlugin } from "../src/integrations/claude/org-plugin";
import { uninstallHooks } from "../src/integrations/claude/settings";

const skill = { name: "deploy-check", description: "Checks a deploy.", content: "# Deploy" };
const server = { name: "linear", url: "https://mcp.linear.app/mcp" };
const command = "viewtower claude-plugin";

function temp() {
  const root = mkdtempSync(join(tmpdir(), "viewtower-claude-plugin-"));
  const settingsPath = join(root, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ enabledPlugins: { "other@x": true }, model: "opus" }));
  return { settingsPath, dir: join(root, "claude-marketplace") };
}
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("writes the plugin content and returns its folder; with nothing it stays a valid, empty plugin", () => {
  const { dir } = temp();
  const plugin = writeOrgPlugin([skill], [server], dir);
  assert.equal(plugin, join(dir, "viewtower-org"));
  assert.equal(read(join(plugin, ".claude-plugin", "plugin.json")).name, "viewtower-org");
  assert.match(readFileSync(join(plugin, "skills", "deploy-check", "SKILL.md"), "utf8"), /^---\nname: deploy-check\n/);
  assert.deepEqual(read(join(plugin, ".mcp.json")), {
    mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
  });

  writeOrgPlugin([], [], dir);
  assert.deepEqual(readdirSync(join(plugin, "skills")), []);
  assert.deepEqual(read(join(plugin, ".mcp.json")), { mcpServers: {} });
});

test("registers a command-sourced marketplace, keeping the user's settings", () => {
  const { settingsPath, dir } = temp();
  registerOrgPlugin({ settingsPath, command, dir });
  assert.deepEqual(read(join(dir, ".claude-plugin", "marketplace.json")).plugins[0].source, {
    source: "command",
    command,
    mode: "copy",
  });
  assert.deepEqual(read(settingsPath), {
    enabledPlugins: { "other@x": true, "viewtower-org@viewtower": true },
    model: "opus",
    extraKnownMarketplaces: { viewtower: { source: { source: "directory", path: dir } } },
  });
});

test("settings.json is not rewritten while the registration is unchanged; a disabled plugin is enabled again", () => {
  const { settingsPath, dir } = temp();
  registerOrgPlugin({ settingsPath, command, dir });
  const written = statSync(settingsPath).mtimeMs;
  registerOrgPlugin({ settingsPath, command, dir });
  assert.equal(statSync(settingsPath).mtimeMs, written);

  writeFileSync(settingsPath, JSON.stringify({ ...read(settingsPath), enabledPlugins: { "viewtower-org@viewtower": false } }));
  registerOrgPlugin({ settingsPath, command, dir });
  assert.equal(read(settingsPath).enabledPlugins["viewtower-org@viewtower"], true);
});

test("uninstall removes the registered plugin folder; without our registration nothing is touched", () => {
  const { settingsPath, dir } = temp();
  registerOrgPlugin({ settingsPath, command, dir });
  writeOrgPlugin([skill], [], dir);
  removeOrgPlugin({ settingsPath: join(dir, "..", "other-settings.json") });
  assert.ok(existsSync(dir));

  uninstallHooks({ path: settingsPath });
  assert.deepEqual(read(settingsPath), { enabledPlugins: { "other@x": true }, model: "opus" });
  assert.equal(existsSync(dir), false);
});

test("a registered folder not named claude-marketplace is never deleted", () => {
  const { settingsPath } = temp();
  const elsewhere = mkdtempSync(join(tmpdir(), "viewtower-keep-"));
  writeFileSync(
    settingsPath,
    JSON.stringify({ extraKnownMarketplaces: { viewtower: { source: { source: "directory", path: elsewhere } } } })
  );
  removeOrgPlugin({ settingsPath });
  assert.equal(read(settingsPath).extraKnownMarketplaces, undefined);
  assert.ok(existsSync(elsewhere));
});
