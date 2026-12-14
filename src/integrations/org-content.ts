import { logError } from "../helpers/errors";
import type { OrgMcpServer, OrgSkill } from "../services/company/sync";
import * as codex from "./codex/settings";
import { writeCodexOrg } from "./codex/org-content";
import * as opencode from "./opencode/settings";
import { writeOpencodeOrg } from "./opencode/org-content";

/**
 * The company's skills and connectors as files, for the agents that read them so (Claude fetches its plugin itself).
 * Skills in ~/.agents/skills serve Codex and opencode both. An agent without hooks gets empty lists: ours are removed.
 * After a sync, logout, init and uninstall. Never throws.
 */
export function writeOrgContent(skills: OrgSkill[], servers: OrgMcpServer[]): void {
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
}
