import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../../helpers/paths";
import { getDb } from "../../storage/database";
import { integrationFor, integrationsFor, type Integration } from "../../integrations";
import { parseArgs } from "../helper/args";
import { logError } from "../../helpers/errors";
import { logout, managed } from "../../services/company/session";
import { writeOrgContent } from "../../integrations/org-content";
import { deleteSettings, getSetting } from "../../storage/tables/settings";
import { syncNow } from "../../services/company/sync";
import { DASHBOARD_URL, restartDashboard } from "../../dashboard/autostart";
import { runLogin } from "./login";
import { installRuntime, removeRuntime } from "../../integrations/shared/runtime";

// init / uninstall: register or remove the selected integrations' hooks (--agent claude,codex for several).

/** The agents and the --settings path, which only fits a single agent. */
function selection(flags: Record<string, string | true>): { integrations: Integration[]; path?: string } {
  const integrations = integrationsFor(typeof flags.agent === "string" ? flags.agent : undefined);
  const path = typeof flags.settings === "string" ? flags.settings : undefined;
  if (path && integrations.length > 1) throw new Error("--settings works with a single --agent only.");
  return { integrations, path };
}

export async function runInit(args: string[]): Promise<void> {
  const { flags } = parseArgs(args);
  const { integrations, path } = selection(flags);
  // --local: the hooks run this checkout's build with node (fast), also when init runs from src with tsx.
  const localEntry = flags.local ? localBuild() : undefined;
  getDb(); // create the database with the starter rules right away
  // Every init starts fresh: no session and the default server unless --login/--server set them again.
  logout();
  deleteSettings("server_url");
  // Order: login (fails → nothing installed), then hooks, then dashboard.
  if (flags.login) {
    await runLogin(typeof flags.server === "string" ? ["--server", flags.server] : [], { dashboard: false });
    console.log("");
  }
  // Default: hooks run a fixed copy with node (fast); --installed uses the global command.
  const entry = localEntry ?? (flags.installed ? undefined : installRuntime());
  for (const integration of integrations) {
    const result = integration.installHooks({ path, installed: flags.installed === true, localEntry: entry });
    console.log(
      `✔ viewtower AI-Coding Governance hooks registered in ${integration.name}${localEntry ? ` (local copy: ${localEntry})` : "."}`
    );
    if (result.replaced) console.log(`  replaced ${result.replaced} earlier gateway hook(s)`);
    const pluginProblem = integration.installPlugin?.();
    if (pluginProblem) console.log(`\n${pluginProblem}`);
    if (integration.setupNotes) console.log(integration.setupNotes);
  }
  // The login's sync ran before the hooks existed (it checks the account first), so Codex and opencode got no files then.
  writeStoredOrgContent();
  console.log("");
  const names = integrations.map((i) => i.name).join(" and ");
  console.log(`Your ${names} sessions are now audited by viewtower. Open the developer dashboard and get started.`);
  if (!flags.login) console.log("Login to use the managed version of viewtower.ai:  npx viewtower login");
  console.log("");
  console.log(`Your Developer Dashboard: ${DASHBOARD_URL}`);
  await restartDashboard();
}

/**
 * This checkout's dist/main.js. Hooks never run src with tsx: starting tsx on every tool call is slow.
 * Run from src (tsx), it builds first, so the hooks get the current code.
 */
function localBuild(): string {
  if (__filename.endsWith(".ts")) {
    console.log("Building this checkout for the hooks (npm run build)…");
    // shell: npm is npm.cmd on Windows. A running --local session may miss a hook call while dist is rebuilt.
    const build = spawnSync("npm", ["run", "build"], { cwd: PACKAGE_ROOT, stdio: "inherit", shell: true });
    if (build.status !== 0) throw new Error("npm run build failed; the hooks were not changed.");
  }
  const entry = join(PACKAGE_ROOT, "dist", "main.js");
  if (!existsSync(entry)) throw new Error("No build found (dist/main.js). Run npm run build first.");
  return entry;
}

/**
 * The last synced skills, connectors and provider as files for the agents now installed; logged out: none.
 * Agents whose hooks were just removed get none of them, so their provider values are restored.
 */
function writeStoredOrgContent(): void {
  const stored = (key: string) => (managed() ? JSON.parse(getSetting(key) ?? "[]") : []);
  const provider = managed() ? JSON.parse(getSetting("company:provider") ?? "null") : null;
  writeOrgContent(stored("company:skills"), stored("company:mcp_servers"), provider);
}

export async function runUninstall(args: string[]): Promise<void> {
  const { flags } = parseArgs(args);
  const { integrations, path } = selection(flags);
  // Best effort: tell the company server the hooks are gone.
  if (managed()) await syncNow(false).catch((err) => logError("sync", err));
  for (const integration of integrations) {
    integration.uninstallPlugin?.();
    const result = integration.uninstallHooks({ path });
    console.log(
      result.removed
        ? `Removed ${result.removed} gateway hook(s) from ${result.path}${result.backup ? ` (backup: ${result.backup})` : ""}. Your data in the gateway folder was kept.`
        : `No gateway hooks found in ${result.path}.`
    );
  }
  writeStoredOrgContent(); // removes ours where no hooks are left; skills stay while Codex or opencode still uses them
  // The runtime copy is shared by all agents: remove it only when none still has hooks.
  if (!["claude", "codex", "opencode"].some((id) => integrationFor(id).hooksInstalled())) removeRuntime();
}
