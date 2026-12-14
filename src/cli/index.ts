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

export const USAGE = [
  "  viewtower init --agent claude|codex|opencode[,…] [--login] [--dashboard] [--installed | --local] [--settings path]   (register agent hooks; --login also logs in; the dashboard starts in the background)",
  "  viewtower uninstall --agent claude|codex|opencode[,…] [--settings path]  (remove the hooks again; --settings with one agent only)",
  "  viewtower login [--server url]   (log in to your company in the browser; rules sync automatically)",
  "  viewtower logout   (end the company login; rules become editable again)",
  "  viewtower sync     (sync with your company now: rules, skills, connectors; agents and the dashboard also do it on their own)",
  "  viewtower dashboard [--port 4717] [--no-open]   (local web dashboard: activity, rules, mode, token savings)",
  "  viewtower dashboard --stop                       (stop the running dashboard)",
  "  viewtower claude-plugin   (run by Claude Code at session start: syncs and prints the company plugin folder)",
  "  viewtower report [--base <branch|commit>] [--head <commit>] [--out viewtower-report]   (AI change report; in CI the range comes from the merge request or push)",
];
