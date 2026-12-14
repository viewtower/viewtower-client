import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OrgMcpServer, OrgSkill } from "../../services/company/sync";
import { writeFileIfChanged, writeSkills } from "../shared/skills";

// The company's skills and remote MCP servers for Codex, as plain files (Codex has no command-sourced plugins):
// skills in ~/.agents/skills/viewtower-<name> (Codex picks them up live), MCP servers as a marked block at the
// end of config.toml (the Codex app reads it at app start only). Names are prefixed so a user's own skills and
// servers are never touched; the block is cut out as text, so the rest of config.toml stays byte for byte.

const PREFIX = "viewtower-";
const BEGIN = "# >>> viewtower: company connectors (managed, do not edit) >>>";
const END = "# <<< viewtower <<<";
const BLOCK = /\n*# >>> viewtower: company connectors \(managed, do not edit\) >>>\n[\s\S]*?# <<< viewtower <<<\n?/;

export const codexSkillsDir = () => join(homedir(), ".agents", "skills");
export const codexConfigPath = () => join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");

/** Writes the skills and the connector block; empty lists remove ours. Files change only when their content does. */
export function writeCodexOrg(
  skills: OrgSkill[],
  servers: OrgMcpServer[],
  { skillsDir = codexSkillsDir(), configPath = codexConfigPath() }: { skillsDir?: string; configPath?: string } = {}
): void {
  writeSkills(skillsDir, skills, PREFIX);
  const text = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const rest = text.replace(BLOCK, "\n").replace(/\n+$/, "\n");
  // Names are slugs and URLs validated https by the sync; JSON strings are valid TOML basic strings.
  const tables = servers.map((s) => `[mcp_servers.${PREFIX}${s.name}]\nurl = ${JSON.stringify(s.url)}\n`).join("");
  const next = servers.length ? `${rest.trim() ? `${rest}\n` : ""}${BEGIN}\n${tables}${END}\n` : rest.trim() ? rest : "";
  if (next !== text && (existsSync(configPath) || next)) writeFileIfChanged(configPath, next);
}
