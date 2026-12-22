import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { packageFile } from "../../helpers/paths";
import { hasPrior } from "./provider-prior";

// Shared JSON hook installer. Integrations supply their path and matcher syntax.

const PACKAGE_NAME = "viewtower";

interface HookHandler {
  type?: string;
  command?: string;
  [key: string]: unknown;
}

interface HookEntry {
  matcher?: string;
  hooks?: HookHandler[];
  [key: string]: unknown;
}

type Settings = Record<string, unknown> & { hooks?: Record<string, HookEntry[] | undefined> };

const PHASES = [
  { event: "PreToolUse", phase: "pre" },
  { event: "PostToolUse", phase: "post" },
  // Context resets (compaction, /clear): the "skip unchanged re-reads" memory must be cleared.
  { event: "PreCompact", phase: "session" },
  { event: "SessionStart", phase: "session" },
] as const;

type Phase = (typeof PHASES)[number]["phase"] | "prompt";
const PROMPT_PHASE = { event: "UserPromptSubmit", phase: "prompt" as const };
// Claude Code fires this instead of PostToolUse when a tool fails (e.g. a non-zero exit); without it the call stays "running".
const FAILURE_PHASE = { event: "PostToolUseFailure", phase: "post" as const };
const ALL_PHASES = [...PHASES, PROMPT_PHASE, FAILURE_PHASE];

// Package/installed commands, or the exact --local shape hookCommand writes (not any cli.js/main.js).
const OUR_COMMAND =
  /(?:^|\s)viewtower(?:@\S+)?\s+hook\s+(?:pre|post|session|prompt)\b|^(?:npx tsx|node) "[^"]+\/(?:src\/main\.ts|dist\/main\.js)" hook (?:pre|post|session|prompt) --agent \S+$/;

export function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(packageFile("package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "latest";
  } catch {
    return "latest";
  }
}

/**
 * The command Claude Code runs on every tool call. Pinned to this version and --prefer-offline,
 * so after the first download npx starts it from its cache without asking the registry.
 */
export interface HookCommandOptions {
  integration?: string;
  /** Use the globally installed `viewtower` command (fastest startup). */
  installed?: boolean;
  /**
   * Run exactly this copy of the gateway, e.g. a local checkout: the path of its start file
   * (src/main.ts is run with tsx, dist/main.js with node).
   */
  localEntry?: string;
}

export function hookCommand(phase: Phase, options: HookCommandOptions & { integration: string }): string {
  return cliCommand(`hook ${phase} --agent ${options.integration}`, options);
}

/** A viewtower command line run the way the hooks are (same copy and runner). */
export function cliCommand(args: string, options: HookCommandOptions): string {
  if (options.localEntry) {
    const entry = options.localEntry.replace(/\\/g, "/");
    return `${entry.endsWith(".ts") ? "npx tsx" : "node"} "${entry}" ${args}`;
  }
  if (options.installed) return `viewtower ${args}`;
  return `npx -y --prefer-offline ${PACKAGE_NAME}@${packageVersion()} ${args}`;
}

export function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8").replace(/^﻿/, "");
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Settings;
  } catch {
    // fall through
  }
  throw new Error(`${path} is not valid JSON. Fix it first; nothing was changed.`);
}

/** Removes our hook handlers; drops entries that end up empty. Returns how many handlers were removed. */
function removeOurHooks(settings: Settings): number {
  let removed = 0;
  for (const { event } of ALL_PHASES) {
    const entries = settings.hooks?.[event];
    if (!Array.isArray(entries)) continue;
    const kept: HookEntry[] = [];
    for (const entry of entries) {
      const handlers = Array.isArray(entry.hooks) ? entry.hooks : [];
      const others = handlers.filter((h) => !(typeof h.command === "string" && OUR_COMMAND.test(h.command)));
      removed += handlers.length - others.length;
      if (others.length > 0 || handlers.length === 0) kept.push({ ...entry, hooks: others });
    }
    if (kept.length) settings.hooks![event] = kept;
    else delete settings.hooks![event];
  }
  if (settings.hooks && Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return removed;
}

/** True while the file holds the company's provider key: a backup would keep it after logout. */
const holdsCompanyKey = (path: string) =>
  hasPrior("claude") && existsSync(path) && readFileSync(path, "utf8").includes('"ANTHROPIC_AUTH_TOKEN"');

export function writeSettings(
  path: string,
  settings: Settings,
  { backup: keep = !holdsCompanyKey(path), mode }: { backup?: boolean; mode?: number } = {}
): string | null {
  mkdirSync(dirname(path), { recursive: true });
  let backup: string | null = null;
  if (keep && existsSync(path)) {
    backup = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    copyFileSync(path, backup);
  }
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n", { mode });
  return backup;
}

export interface InstallResult {
  path: string;
  backup: string | null;
  replaced: number;
  commands: string[];
}

export function installHooks(
  options: {
    path: string;
    matcher?: string;
    capturePrompts?: boolean;
    /** Also record failed tool calls (PostToolUseFailure; Claude Code only). */
    recordFailures?: boolean;
    statusMessages?: Record<string, string>;
  } & HookCommandOptions & { integration: string }
): InstallResult {
  const path = options.path;
  const settings = readSettings(path);
  const replaced = removeOurHooks(settings);
  settings.hooks ??= {};
  const commands: string[] = [];
  const phases = [
    ...PHASES,
    ...(options.capturePrompts ? [PROMPT_PHASE] : []),
    ...(options.recordFailures ? [FAILURE_PHASE] : []),
  ];
  for (const { event, phase } of phases) {
    const command = hookCommand(phase, options);
    commands.push(command);
    const entries = settings.hooks[event] ?? [];
    const statusMessage = options.statusMessages?.[event];
    entries.push({
      matcher: options.matcher ?? "*",
      hooks: [{ type: "command", command, ...(statusMessage ? { statusMessage } : {}) }],
    });
    settings.hooks[event] = entries;
  }
  const backup = writeSettings(path, settings);
  return { path, backup, replaced, commands };
}

export function uninstallHooks(options: { path: string }): { path: string; backup: string | null; removed: number } {
  const path = options.path;
  const settings = readSettings(path);
  const removed = removeOurHooks(settings);
  const backup = removed > 0 ? writeSettings(path, settings) : null;
  return { path, backup, removed };
}

/** True when every event in PHASES still has our hook handler (reported to the organization server on sync). */
export function hooksInstalled(path: string): boolean {
  let settings: Settings;
  try {
    settings = readSettings(path);
  } catch {
    return false;
  }
  return PHASES.every(({ event }) => {
    const entries = settings.hooks?.[event];
    return (
      Array.isArray(entries) &&
      entries.some(
        (e) => Array.isArray(e.hooks) && e.hooks.some((h) => typeof h.command === "string" && OUR_COMMAND.test(h.command))
      )
    );
  });
}
