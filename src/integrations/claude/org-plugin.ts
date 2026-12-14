import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { GATEWAY_DIR } from "../../storage/database";
import type { OrgMcpServer, OrgSkill } from "../../services/company/sync";
import { readSettings, writeSettings } from "../shared/settings";
import { writeFileIfChanged, writeSkills } from "../shared/skills";

// The company's skills and remote MCP servers as one Claude Code plugin ("viewtower-org"). Its marketplace
// entry is a command source: on every session start Claude runs `viewtower claude-plugin` in the background,
// which syncs and prints the plugin folder; Claude copies it and reloads changes in the running session.
// A plain folder would be read before the SessionStart hook syncs, so it always lagged one session behind.
// Skills show as viewtower-org:<name>; without a company login the plugin is empty.

const MARKETPLACE = "viewtower";
const PLUGIN = "viewtower-org";
const PLUGIN_ID = `${PLUGIN}@${MARKETPLACE}`;
const DESCRIPTION = "Skills and connectors of your organisation, synced by viewtower";

const DIR_NAME = "claude-marketplace";
export const orgMarketplaceDir = () => join(GATEWAY_DIR, DIR_NAME);

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};

/** The plugin's content (also when empty: Claude refuses a plugin folder without content). Returns the folder. */
export function writeOrgPlugin(skills: OrgSkill[], servers: OrgMcpServer[], dir = orgMarketplaceDir()): string {
  const plugin = join(dir, PLUGIN);
  writeFileIfChanged(
    join(plugin, ".claude-plugin", "plugin.json"),
    json({ name: PLUGIN, version: "1.0.0", description: DESCRIPTION })
  );
  mkdirSync(join(plugin, "skills"), { recursive: true });
  writeSkills(join(plugin, "skills"), skills, "");
  writeFileIfChanged(
    join(plugin, ".mcp.json"),
    json({ mcpServers: Object.fromEntries(servers.map((s) => [s.name, { type: "http", url: s.url }])) })
  );
  return plugin;
}

/**
 * Hook install: the marketplace whose plugin comes from `command`, declared and enabled in settings.json.
 * Claude only runs the command after a one-time `claude plugin install` (installOrgPlugin, run by init).
 */
export function registerOrgPlugin({
  settingsPath,
  command,
  dir = orgMarketplaceDir(),
}: {
  settingsPath: string;
  command: string;
  dir?: string;
}): void {
  writeFileIfChanged(
    join(dir, ".claude-plugin", "marketplace.json"),
    json({
      name: MARKETPLACE,
      owner: { name: "viewtower" },
      // copy: Claude refuses link mode on Windows.
      plugins: [{ name: PLUGIN, description: DESCRIPTION, source: { source: "command", command, mode: "copy" } }],
    })
  );
  const settings = readSettings(settingsPath);
  const marketplaces = record(settings.extraKnownMarketplaces);
  const enabled = record(settings.enabledPlugins);
  const source = { source: { source: "directory", path: dir } };
  // settings.json is only rewritten (with a backup) when the registration changes.
  if (JSON.stringify(marketplaces[MARKETPLACE]) === JSON.stringify(source) && enabled[PLUGIN_ID] === true) return;
  settings.extraKnownMarketplaces = { ...marketplaces, [MARKETPLACE]: source };
  settings.enabledPlugins = { ...enabled, [PLUGIN_ID]: true };
  writeSettings(settingsPath, settings);
}

/**
 * Unregisters the plugin and deletes the folder registered for it (only one named claude-marketplace, as we
 * write it). Without our registration in settingsPath nothing is touched.
 */
export function removeOrgPlugin({ settingsPath }: { settingsPath: string }): void {
  const settings = readSettings(settingsPath);
  const marketplaces = record(settings.extraKnownMarketplaces);
  const enabled = record(settings.enabledPlugins);
  if (!(MARKETPLACE in marketplaces) && !(PLUGIN_ID in enabled)) return;
  const dir = record(record(marketplaces[MARKETPLACE]).source).path;
  delete marketplaces[MARKETPLACE];
  delete enabled[PLUGIN_ID];
  for (const [key, value] of [
    ["extraKnownMarketplaces", marketplaces],
    ["enabledPlugins", enabled],
  ] as const) {
    if (Object.keys(value).length) settings[key] = value;
    else delete settings[key];
  }
  writeSettings(settingsPath, settings);
  if (typeof dir === "string" && basename(dir) === DIR_NAME) rmSync(dir, { recursive: true, force: true });
}

/** Runs the claude CLI. shell on Windows: an npm install is claude.cmd. */
function claudeCli(args: string[]): { ok: boolean; output: string } {
  const win = process.platform === "win32";
  const run = spawnSync("claude", win ? args.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : args, {
    encoding: "utf8",
    shell: win,
    timeout: 120_000,
  });
  return { ok: run.status === 0, output: `${run.stdout ?? ""}${run.stderr ?? ""}`.trim() };
}

/**
 * init: lets Claude accept and run the plugin command (--yes: the person running init accepts it). Install,
 * then update, so a changed command (another runtime path) applies too. Returns a hint when it failed.
 * Claude ignores --yes inside a Claude Code session, so init must run in a normal terminal.
 */
export function installOrgPlugin(dir = orgMarketplaceDir()): string | undefined {
  claudeCli(["plugin", "marketplace", "add", dir]); // fails harmlessly when it is already known
  // A second init finds it installed: then the update is what counts.
  const install = claudeCli(["plugin", "install", PLUGIN_ID, "--yes"]);
  const update = claudeCli(["plugin", "update", PLUGIN_ID, "--yes"]);
  if (install.ok || update.ok) return undefined;
  return `Claude Code could not install the viewtower-org plugin (company skills and connectors):\n${install.output}\nRun in a terminal: claude plugin install ${PLUGIN_ID}`;
}

/** uninstall: best effort, a missing claude CLI or plugin is fine. */
export function uninstallOrgPlugin(): void {
  claudeCli(["plugin", "uninstall", PLUGIN_ID]);
  claudeCli(["plugin", "marketplace", "remove", MARKETPLACE]);
}
