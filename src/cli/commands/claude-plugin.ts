import { logError } from "../../helpers/errors";
import { writeOrgPlugin } from "../../integrations/claude/org-plugin";
import * as claude from "../../integrations/claude/settings";
import { managed } from "../../services/company/session";
import { syncNow } from "../../services/company/sync";
import { getSetting } from "../../storage/tables/settings";

const stored = (key: string) => JSON.parse(getSetting(key) ?? "[]");

/**
 * Claude Code runs this on every session start (the org plugin's command source): sync, write the company's
 * skills and connectors, print the plugin folder as the only stdout line. Logged out: an empty plugin.
 */
export async function runClaudePlugin(): Promise<void> {
  // A failed sync keeps the last stored skills and connectors.
  if (managed()) await syncNow(claude.hooksInstalled()).catch((err) => logError("sync", err));
  process.stdout.write(writeOrgPlugin(stored("company:skills"), stored("company:mcp_servers")) + "\n");
}
