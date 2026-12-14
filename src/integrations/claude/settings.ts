import { homedir } from "node:os";
import { join } from "node:path";
import * as shared from "../shared/settings";
import { installOrgPlugin, registerOrgPlugin, removeOrgPlugin, uninstallOrgPlugin } from "./org-plugin";
export { hookCommand, packageVersion } from "../shared/settings";
export type { HookCommandOptions, InstallResult } from "../shared/settings";
export function defaultSettingsPath(): string {
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
}
export function installHooks(options: { path?: string } & shared.HookCommandOptions = {}) {
  const result = shared.installHooks({
    ...options,
    path: options.path ?? defaultSettingsPath(),
    integration: "claude",
    capturePrompts: true,
    recordFailures: true,
  });
  // The organization's skills and connectors: a plugin Claude fetches from viewtower at each session start.
  registerOrgPlugin({ settingsPath: result.path, command: shared.cliCommand("claude-plugin", options) });
  return result;
}

/** init only (runs the claude CLI): the one-time plugin install; a hint when it failed. */
export const installPlugin = installOrgPlugin;
/** uninstall only (runs the claude CLI). */
export const uninstallPlugin = uninstallOrgPlugin;
export function uninstallHooks(options: { path?: string } = {}) {
  const result = shared.uninstallHooks({ path: options.path ?? defaultSettingsPath() });
  removeOrgPlugin({ settingsPath: result.path });
  return result;
}
export function hooksInstalled(path?: string) {
  return shared.hooksInstalled(path ?? defaultSettingsPath());
}
