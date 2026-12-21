import { runClaudePlugin } from "./commands/claude-plugin";
import { runDashboard } from "./commands/dashboard";
import { runHook } from "./commands/hook";
import { runLogin, runLogout, runSync } from "./commands/login";
import { runReport } from "./commands/report";
import { runInit, runUninstall } from "./commands/setup";

// The command table: which command runs what (like the routes of a web app).

export type Command = (args: string[]) => void | Promise<void>;

export const COMMANDS: Record<string, Command> = {
  hook: runHook,
  init: runInit,
  uninstall: runUninstall,
  dashboard: runDashboard,
  report: runReport,
  login: runLogin,
  logout: runLogout,
  sync: runSync,
  "claude-plugin": runClaudePlugin,
};

// Commands meant for people. Also runnable: claude-plugin (Claude Code calls it) and report (CI, see README).
export const USAGE = [
  "  viewtower init --agent claude|codex|opencode[,…] [--login] [--dashboard] [--installed | --local] [--settings <path>]",
  "      Register viewtower.ai with your AI Agent hooks and start the dashboard. --login also logs in to your organization.",
  "  viewtower uninstall --agent claude|codex|opencode[,…] [--settings <path>]",
  "      Remove viewtower.ai hooks from your AI Agent.",
  "  viewtower login [--server <url>]",
  "      Log in to your organization in the browser. Rules, skills and connectors then sync automatically.",
  "  viewtower logout",
  "      Logout from your organization. The rules stay as local, editable rules.",
  "  viewtower sync",
  "      Sync with your organization now.",
  "  viewtower dashboard [--port <4717>] [--no-open]",
  "      Open the local developer dashboard.",
  "  viewtower dashboard --stop",
  "      Stop the running developer dashboard.",
];
