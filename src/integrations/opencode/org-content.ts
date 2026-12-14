import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OrgMcpServer } from "../../services/company/sync";
import { writeFileIfChanged } from "../shared/skills";

// The company's remote MCP servers for opencode, in its global opencode.json (a plugin can't add MCP servers).
// Skills need nothing here: opencode reads ~/.agents/skills, where they are written for Codex and opencode alike.
// Only entries named viewtower-<name> are ours; everything else in the file stays as it is.

const PREFIX = "viewtower-";

export const opencodeConfigPath = () =>
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "opencode.json");

/** Sets our servers under mcp.servers; an empty list removes ours. Writes only on change, never creates an empty file. */
export function writeOpencodeOrg(servers: OrgMcpServer[], configPath = opencodeConfigPath()): void {
  const text = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  if (!text && !servers.length) return;
  let config: { mcp?: { servers?: Record<string, unknown> } };
  try {
    config = text.trim() ? JSON.parse(text) : {};
  } catch {
    // Comments (JSONC) or broken JSON: never rewrite a file we can't read back exactly.
    throw new Error(`${configPath} is not plain JSON, so the company connectors were not added. Add them by hand.`);
  }
  const current = config.mcp?.servers ?? {};
  const next: Record<string, unknown> = Object.fromEntries(Object.entries(current).filter(([name]) => !name.startsWith(PREFIX)));
  for (const s of servers) next[PREFIX + s.name] = { type: "remote", url: s.url };
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  config.mcp = { ...config.mcp, servers: next };
  if (!Object.keys(next).length) delete config.mcp.servers;
  if (!Object.keys(config.mcp).length) delete config.mcp;
  writeFileIfChanged(configPath, JSON.stringify(config, null, 2) + "\n");
}
