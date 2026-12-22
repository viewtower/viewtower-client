import { transaction } from "../../storage/database";
import { getSetting, setSetting } from "../../storage/tables/settings";
import { APPROVAL_MODES, type ApprovalMode } from "../../entities/tool-call";
import { logError } from "../../helpers/errors";
import type { Integration } from "../../integrations";
import { writeOrgContent } from "../../integrations/org-content";
import { setFeature, setMode } from "../settings";
import { parseRule } from "../tool-security/matching/pattern";
import type { RuleFile, RuleObject } from "../tool-security/rule-files/rule-file";
import { importRules } from "../tool-security/rule-files/rule-sets";
import { uploadActivity } from "./activity";
import { post } from "./api";
import { managed } from "./session";

// Company rules sync: the server's rule groups replace all local rules. The full replace on every
// sync also reverts local edits to the SQLite rules.

const INTERVAL_MS = 5 * 60_000;

export interface CompanyConfig {
  sync_approved_activities: boolean;
  sync_denied_activities: boolean;
  enable_traces: boolean;
  enable_github_pipeline: boolean;
  // Missing on older servers: treated as developers_choice.
  enforcement_mode?: "enforce" | "monitor" | "developers_choice";
  // The company's features; missing on older servers: rules on, skills and connectors off (none are sent then).
  rules_enabled?: boolean;
  skills_enabled?: boolean;
  connectors_enabled?: boolean;
}

// Bump when the client starts reading a new bundle field: an upgraded client then fetches the full bundle once
// instead of reporting its version as current.
const BUNDLE_FORMAT = "5";

export interface OrgSkill {
  name: string;
  description: string;
  content: string;
}
export interface OrgMcpServer {
  name: string;
  url: string;
}

export interface OrgProviderModel {
  model: string;
  label: string;
}
export interface OrgProvider {
  base_url: string;
  models: OrgProviderModel[];
  default_model: string;
  api_key: string;
  key_source: "own" | "global";
}

export interface SyncBundle {
  version: number;
  // Missing on older servers: not an admin.
  is_admin?: boolean;
  // The client's known_version is current: nothing else is sent, the local copy stays.
  unchanged?: boolean;
  config: CompanyConfig;
  rule_groups: Array<{
    id: string;
    title: string;
    subtitle: string | null;
    rules: Array<{
      skill: string;
      command: string | null;
      comment: string | null;
      techstack_labels?: string[];
      allowed: boolean;
      // Missing on older servers: global.
      approval_mode?: string;
    }>;
  }>;
  // Missing on older servers, empty when the company turned the type off.
  skills?: OrgSkill[];
  mcp_servers?: OrgMcpServer[];
  // Missing on older servers; null when the company has none (or no key for this developer).
  provider?: OrgProvider | null;
}

// Names become folder and config keys on disk, URLs go into agent configs: the server is not trusted with either.
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const REMOTE_URL = /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$))/i;
const MODEL_ID = /^[^\s\x00-\x1f\x7f]+$/;
const remoteUrl = (url: unknown): url is string =>
  typeof url === "string" && REMOTE_URL.test(url) && !/^[a-z]+:\/\/[^/]*@/i.test(url);
const providerUrl = (url: unknown): url is string => remoteUrl(url) && URL.canParse(url) && !/[\s?#]/.test(url);
const validName = (name: unknown) => typeof name === "string" && name.length <= 54 && NAME.test(name);

/** The bundle's skills and MCP servers the client can write safely; others are skipped (and logged), not fatal. */
export function orgContent(bundle: Pick<SyncBundle, "skills" | "mcp_servers">) {
  const keep =
    <T extends { name: unknown }>(kind: string, ok: (item: T) => boolean) =>
    (item: T) => {
      if (validName(item.name) && ok(item)) return true;
      logError("sync", `Skipped ${kind} ${JSON.stringify(item.name)}: invalid name or fields`);
      return false;
    };
  return {
    skills: (bundle.skills ?? []).filter(
      keep("skill", (s) => typeof s.description === "string" && s.description.trim() !== "" && typeof s.content === "string")
    ),
    mcpServers: (bundle.mcp_servers ?? []).filter(keep("MCP server", (s) => remoteUrl(s.url))),
  };
}

/** The bundle's provider if every field is safe to write into agent configs; otherwise null (and logged, never the key). */
export function orgProvider(bundle: Pick<SyncBundle, "provider">): OrgProvider | null {
  const p = bundle.provider;
  if (!p) return null;
  const models = Array.isArray(p.models) ? p.models : [];
  const ok =
    providerUrl(p.base_url) &&
    models.length >= 1 &&
    models.length <= 20 &&
    models.every(
      (m) =>
        typeof m?.model === "string" &&
        m.model.length <= 200 &&
        MODEL_ID.test(m.model) &&
        typeof m.label === "string" &&
        m.label.trim() !== "" &&
        [...m.label].length <= 100 // code points, as the server counts
    ) &&
    new Set(models.map((m) => m.model)).size === models.length &&
    models.some((m) => m.model === p.default_model) &&
    typeof p.api_key === "string" &&
    /^\S+$/.test(p.api_key) &&
    (p.key_source === "own" || p.key_source === "global");
  if (ok)
    return {
      base_url: p.base_url,
      models: models.map((m) => ({ model: m.model, label: m.label })),
      default_model: p.default_model,
      api_key: p.api_key,
      key_source: p.key_source,
    };
  logError("sync", "Skipped the AI provider: invalid fields");
  return null;
}

/** An approval mode this client doesn't know asks every time: it must not turn into a silent allow. */
const approvalOf = (mode: string): ApprovalMode => APPROVAL_MODES.find((m) => m === mode) ?? "ask_developer";

/** Server rule groups as a rule file. Rules the gateway can't parse are skipped (and logged), not fatal. */
export function toRuleFile(bundle: SyncBundle): RuleFile {
  return {
    name: "Company rules",
    version: bundle.version,
    groups: bundle.rule_groups.map((g) => {
      const allow: RuleObject[] = [];
      const deny: RuleObject[] = [];
      for (const r of g.rules) {
        const rule = r.command ? `${r.skill}(${r.command})` : r.skill;
        try {
          parseRule(rule);
        } catch (err) {
          logError("sync", err);
          continue;
        }
        // Blank or non-string labels are dropped here: the rule file reader would reject the whole group.
        const stacks = (r.techstack_labels ?? []).filter((s) => typeof s === "string" && s.trim());
        (r.allowed ? allow : deny).push({
          rule,
          ...(r.comment ? { note: r.comment } : {}),
          ...(stacks.length ? { techStacks: stacks } : {}),
          ...(r.allowed && r.approval_mode ? { approval: approvalOf(r.approval_mode) } : {}),
        });
      }
      return {
        id: `company-${g.id}`.toLowerCase(),
        // A blank title would make the rule file reject every group, so fall back instead.
        title: g.title.trim() || "Company rules",
        ...(g.subtitle ? { description: g.subtitle } : {}),
        allow,
        deny,
      };
    }),
  };
}

/** The synced version, if the last full sync was read in this client's bundle format. */
function knownVersion(): number | undefined {
  const version = getSetting("company:version");
  return version !== undefined && getSetting("company:format") === BUNDLE_FORMAT ? Number(version) : undefined;
}

/** `rules`: company rules written by this sync; 0 and `unchanged` when the server reports the local copy as current. */
export async function syncNow(hooksInstalled: boolean): Promise<{ version: number; rules: number; unchanged: boolean }> {
  const bundle = await post<SyncBundle>("/client/sync", { hooks_installed: hooksInstalled, known_version: knownVersion() }, true);
  if (bundle.unchanged) {
    setSetting("company:is_admin", String(bundle.is_admin === true));
    setSetting("company:last_sync", String(Date.now()));
    return { version: bundle.version, rules: 0, unchanged: true };
  }
  const cfg = bundle.config;
  const { skills, mcpServers } = orgContent(bundle);
  const provider = orgProvider(bundle);
  const synced = transaction(() => {
    setSetting("company:skills", JSON.stringify(skills));
    setSetting("company:mcp_servers", JSON.stringify(mcpServers));
    setSetting("company:provider", JSON.stringify(provider));
    const result = importRules(toRuleFile(bundle), "replace", "company");
    setFeature("traces", cfg.enable_traces);
    setFeature("pipelines", cfg.enable_github_pipeline);
    // A company without rules sends none (removed above) and fixes no mode: the developer decides, starting with
    // the mode off once (first sync of a login, or when the company turns rules off), so the client does nothing unexpected.
    // Likewise rules turning on (first sync of a login, or the company enables them) start Monitor and token savings once.
    const rulesOn = cfg.rules_enabled !== false;
    const before = getSetting("company:rules_enabled");
    if (!rulesOn && before !== "false") {
      setMode("off");
      setFeature("tokenSavings", false);
    }
    if (rulesOn && before !== "true") {
      setMode("monitor");
      setFeature("tokenSavings", true);
    }
    setSetting("company:rules_enabled", String(rulesOn));
    // Read by getMode(); the developer's own mode stays stored underneath. Logout deletes it.
    setSetting("company:mode", rulesOn ? (cfg.enforcement_mode ?? "developers_choice") : "developers_choice");
    setSetting("company:config", JSON.stringify(cfg));
    setSetting("company:version", String(bundle.version));
    setSetting("company:format", BUNDLE_FORMAT);
    setSetting("company:is_admin", String(bundle.is_admin === true));
    setSetting("company:last_sync", String(Date.now()));
    return { version: bundle.version, rules: result.added, unchanged: false };
  });
  // Claude fetches its plugin through `viewtower claude-plugin`; Codex and opencode read plain files.
  writeOrgContent(skills, mcpServers, provider);
  return synced;
}

/**
 * Session hook, and the dashboard timer while Codex hooks are installed: uploads pending activity, then pulls the
 * company content (known_version: a download only when it changed). Runs when logged in and the
 * last attempt is 5+ minutes old, or always with `force` (agent opened). Never throws: a failed sync keeps the last rules.
 */
export async function maybeSync(integration: Pick<Integration, "hooksInstalled">, force = false): Promise<void> {
  try {
    if (!managed()) return;
    const last = Math.max(Number(getSetting("company:last_sync") ?? 0), Number(getSetting("company:last_attempt") ?? 0));
    if (!force && Date.now() - last < INTERVAL_MS) return;
    // Throttle on attempts too, so an unreachable server isn't asked on every prompt.
    setSetting("company:last_attempt", String(Date.now()));
    // Before syncNow: the rules replace drops the rules that pending calls matched.
    await uploadActivity().catch((err) => logError("activity", err));
    await syncNow(integration.hooksInstalled());
  } catch (err) {
    logError("sync", err);
  }
}

/**
 * Prompt hook and dashboard timer: uploads activity only, no rules pull. uploadActivity calls the server
 * only when there are calls to send, so an idle client makes no requests. At most every 5 minutes. Never throws.
 */
export async function maybeUploadActivity(): Promise<void> {
  try {
    if (!managed()) return;
    if (Date.now() - Number(getSetting("company:last_upload") ?? 0) < INTERVAL_MS) return;
    if (await uploadActivity()) setSetting("company:last_upload", String(Date.now()));
  } catch (err) {
    // Throttle failures too, so an unreachable server isn't asked on every prompt.
    setSetting("company:last_upload", String(Date.now()));
    logError("activity", err);
  }
}
