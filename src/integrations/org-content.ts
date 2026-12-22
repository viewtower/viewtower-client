import { logError } from "../helpers/errors";
import type { OrgMcpServer, OrgProvider, OrgSkill } from "../services/company/sync";
import * as claude from "./claude/settings";
import { writeClaudeProvider } from "./claude/provider";
import * as codex from "./codex/settings";
import { writeCodexProvider } from "./codex/provider";
import { writeCodexOrg } from "./codex/org-content";
import * as opencode from "./opencode/settings";
import { writeOpencodeOrg } from "./opencode/org-content";
import { writeOpencodeProvider } from "./opencode/provider";

/**
 * The company's skills, connectors and AI provider as files and settings, for the agents that read them so (Claude fetches its plugin itself; its provider goes into settings.json).
 * Skills in ~/.agents/skills serve Codex and opencode both. An agent without hooks gets empty lists and no provider: ours are removed, the developer's own values restored.
 * After a sync, logout, init and uninstall. Never throws.
 */
export function writeOrgContent(skills: OrgSkill[], servers: OrgMcpServer[], provider: OrgProvider | null): void {
  const onCodex = codex.hooksInstalled();
  const onOpencode = opencode.hooksInstalled();
  try {
    writeCodexOrg(onCodex || onOpencode ? skills : [], onCodex ? servers : []);
  } catch (err) {
    logError("codex-org", err);
  }
  try {
    writeOpencodeOrg(onOpencode ? servers : []);
  } catch (err) {
    logError("opencode-org", err);
  }
  const providers: Array<[string, () => void]> = [
    ["claude-provider", () => writeClaudeProvider(claude.hooksInstalled() ? provider : null)],
    ["codex-provider", () => writeCodexProvider(onCodex ? provider : null)],
    ["opencode-provider", () => writeOpencodeProvider(onOpencode ? provider : null)],
  ];
  for (const [name, write] of providers) {
    try {
      write();
    } catch (err) {
      logError(name, err);
    }
  }
}
