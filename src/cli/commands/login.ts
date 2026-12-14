import { login, logout, managed } from "../../services/company/session";
import { uploadActivity } from "../../services/company/activity";
import { syncNow } from "../../services/company/sync";
import { integrationFor } from "../../integrations";
import { getSetting } from "../../storage/tables/settings";
import { parseArgs } from "../helper/args";
import { openBrowser, restartDashboard } from "../../dashboard/autostart";

// login: connect this client to the company server via the browser; company rules then sync automatically.

export async function runLogin(args: string[], { dashboard = true } = {}): Promise<void> {
  const { flags } = parseArgs(args);
  // Errors (denied, timeout, server unreachable) end the command via main's fail().
  const email = await login(typeof flags.server === "string" ? flags.server : undefined, (url) => {
    console.log("Log in in your browser. If it doesn't open, visit:");
    console.log(`  ${url}`);
    openBrowser(url);
  });
  const as = email ? ` as ${email}` : "";
  try {
    // Hooks may be installed for either agent, so report them as installed.
    const { version, rules } = await syncNow(true);
    console.log(`✔ Logged in${as}. Company rules v${version} synced (${rules} rules).`);
  } catch (err) {
    // Rejected (e.g. not assigned to a company): don't stay logged in, or the dashboard locks for nothing.
    const status = (err as { status?: number }).status;
    if (status === 401 || status === 403) {
      logout();
      throw err;
    }
    console.log(`✔ Logged in${as}. The first sync failed (${err instanceof Error ? err.message : String(err)}).`);
    console.log("  It is retried when the next agent session starts.");
  }
  if (dashboard) await restartDashboard();
}

/** sync: on demand, what agent sessions and the dashboard do on their own: upload activity, then pull the company content. */
export async function runSync(): Promise<void> {
  if (!managed()) return console.log("Not logged in. Run: viewtower login");
  await uploadActivity();
  const hooks = ["claude", "codex", "opencode"].some((id) => integrationFor(id).hooksInstalled());
  const { version, unchanged } = await syncNow(hooks);
  console.log(`✔ Synced with your company: version ${version}, ${unchanged ? "already up to date" : "updated"}.`);
}

export function runLogout(): void {
  if (!managed()) return console.log("Not logged in.");
  const email = getSetting("auth:email");
  logout();
  console.log(`✔ Logged out${email ? ` (${email})` : ""}. The last company rules stay as local rules.`);
}
