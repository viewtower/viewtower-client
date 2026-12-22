import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  countDeniedCalls,
  getCall,
  markApproved,
  getPromptGroup,
  lastCallId,
  listCallsCompletedSince,
  listCallsForPrompt,
  listCallsSince,
  listProjects,
  listPromptGroups,
  listRecentCalls,
  tokenTotals,
  type PromptGroupRow,
  type ToolCallRow,
} from "../storage/tables/tool-calls";
import { addPass, deleteApproval, listApprovals, saveApproval } from "../storage/tables/rule-approvals";
import { countEnabledRules, findRule, getRule } from "../storage/tables/tool-rules";
import { APPROVAL_MODES, type ApprovalMode } from "../entities/tool-call";
import { inputDescription, summarizeInput } from "../helpers/summary";
import { integrationFor } from "../integrations";
import { getPrompt, lastPromptRowId, promptsSince } from "../storage/tables/prompts";
import { listStrategies, setStrategyState } from "../services/reduction/options";
import type { StrategyState } from "../services/reduction/strategies";
import { callFromRuleSyntax } from "../services/tool-security/matching/pattern";
import {
  defaultsStatus,
  exportRules,
  formatRuleFile,
  importRules,
  previewDefaults,
  previewImport,
  resetToDefaults,
} from "../services/tool-security/rule-files/rule-sets";
import type { Verdict } from "../services/tool-security/matching/engine";
import { parseJsonList, parseJsonOrText } from "../helpers/json";
import {
  FEATURES,
  MODES,
  disabledStacks,
  features,
  companyMode,
  effectiveMode,
  setFeature,
  setMode,
  setStackEnabled,
  type Feature,
  type Mode,
} from "../services/settings";
import { allowCall, allowOptions, pickRules, type CallRef } from "../services/tool-security/allow-call";
import { setUpPipelines } from "../services/pipeline/pipelines";
import { isAdmin, logout, managed, rulesManaged } from "../services/company/session";
import * as codex from "../integrations/codex/settings";
import * as opencode from "../integrations/opencode/settings";
import { maybeSync, maybeUploadActivity } from "../services/company/sync";
import {
  addOrgRules,
  createOrgGroup,
  removeOrgGroup,
  removeOrgRule,
  updateOrgGroup,
  updateOrgRule,
} from "../services/company/org-rules";
import { addSetting, deleteSettings, getSetting, setSetting } from "../storage/tables/settings";
import { logError } from "../helpers/errors";
import { portInUse } from "./autostart";
import {
  addGroup,
  addRule,
  evaluateCall,
  listGroups,
  listRules,
  listStacks,
  moveRule,
  removeGroup,
  removeRule,
  setRuleApproval,
  setRuleEnabled,
  updateGroup,
} from "../services/tool-security/rules";

// Local-only dashboard. It can change policy, so every API call needs the per-machine token
// (blocks other websites from calling it) and a localhost Host header (blocks DNS rebinding).

export interface DashboardOptions {
  port: number;
  token?: string;
  pollMs?: number;
  /** Called by POST /api/stop (`dashboard --stop`); the CLI closes the server and exits. */
  onStop?: () => void;
}

export interface Dashboard {
  server: Server;
  port: number;
  token: string;
  url: string;
  close(): Promise<void>;
}

const RESULT_PREVIEW = 2000;
const MAX_BODY = 64 * 1024;
/** How long an approved "ask every time" call may be retried. */
const PASS_MS = 10 * 60_000;
/** Rule files can hold a few thousand rules. */
const IMPORT_MAX_BODY = 2 * 1024 * 1024;

class HttpError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

/** Why a call got its decision: the matching rule (deny, or the allow rule that covered it), or no allow rule. */
function decisionReason(row: ToolCallRow) {
  if (row.inspect_error !== null) return { kind: "uninspectable", detail: row.inspect_error };
  if (row.rule_id !== null) {
    const effect = row.decision === "denied" || row.decision === "would_deny" ? "deny" : "allow";
    const rule = row.rule === null ? undefined : findRule(effect, row.rule);
    return {
      kind: "rule",
      ruleId: rule?.id ?? row.rule_id,
      effect,
      rule: row.rule,
      note: rule?.note ?? null,
      group: rule?.group_title ?? null,
      deleted: !rule,
      found: row.found_kind ? { kind: row.found_kind, file: row.found_file ?? undefined, value: row.found_value } : null,
    };
  }
  if (row.decision === "denied" || row.decision === "would_deny") return { kind: "unlisted" };
  return null;
}

/** The logged call as the rules see it, for allowing it from the activity. */
function callRef(row: ToolCallRow): CallRef {
  return { toolName: row.tool_name, toolInput: parseJsonOrText(row.tool_input), cwd: row.project ?? process.cwd() };
}

function toCall(row: ToolCallRow, full = false) {
  let result: unknown = parseJsonOrText(row.tool_result);
  if (!full && typeof row.tool_result === "string" && row.tool_result.length > RESULT_PREVIEW) {
    result = row.tool_result.slice(0, RESULT_PREVIEW) + "…";
  }
  return {
    id: row.id,
    toolUseId: row.tool_use_id,
    integration: row.integration,
    sessionId: row.session_id,
    project: row.project,
    tool: row.tool_name,
    summary: summarizeInput(row.tool_input),
    description: inputDescription(row.tool_input),
    decision: row.decision,
    ruleId: row.rule_id,
    reason: decisionReason(row),
    approval: row.approval
      ? {
          rules: parseJsonList(row.approval_rules),
          mode: row.approval,
          approvedAt: row.approved_at,
          inAgent: !!integrationFor(row.integration).capabilities.askPrompt,
        }
      : null,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    promptId: row.prompt_id,
    agentId: row.agent_id,
    durationMs: row.duration_ms,
    tokens: {
      input: row.input_tokens,
      result: row.result_tokens,
      resultAfter: row.result_tokens_after,
    },
    reduction: parseJsonOrText(row.reduction),
    inputRewrite: parseJsonOrText(row.input_rewrite),
    reduced: row.reduced_result !== null,
    ...(full ? { input: parseJsonOrText(row.tool_input), result, reducedResult: parseJsonOrText(row.reduced_result) } : {}),
  };
}

// ---------- prompt groups ----------

function toPrompt(row: PromptGroupRow) {
  const stored = getPrompt(row.prompt_id);
  const integration = integrationFor(row.integration);
  const info = integration.promptInfo(row.transcript_path, row.prompt_id);
  const text = stored?.text ?? info?.text ?? null;
  return {
    promptId: row.prompt_id,
    integration: row.integration,
    sessionId: row.session_id,
    project: row.project,
    text: text === null ? null : (integration.displayPrompt?.(text) ?? text),
    at: stored?.submitted_at ?? info?.at ?? row.first_at,
    lastAt: row.last_at,
    callCount: row.calls,
    denied: row.denied,
    wouldDeny: row.would_deny,
    tokens: { input: row.input_tokens, result: row.result_tokens, saved: row.saved_tokens },
    usage: info?.usage ?? null,
    calls: listCallsForPrompt(row.prompt_id).map((c) => toCall(c)),
  };
}

function toVerdict(v: Verdict) {
  const ref = (r: { id: number; rule: string; note: string | null; group_title?: string | null } | null) =>
    r ? { id: r.id, rule: r.rule, note: r.note, group: r.group_title ?? null } : null;
  return {
    decision: v.decision,
    reason: v.decision === "deny" ? v.reason : null,
    rule: v.decision === "ask" ? ref(v.rules[0]) : v.decision === "deny" && v.reason === "rule" ? ref(v.rule) : null,
    approval: v.decision === "ask" ? v.mode : null,
    matched: v.decision === "deny" && v.reason === "rule" ? v.matched : null,
    found: v.decision === "deny" && v.reason === "rule" ? (v.found ?? null) : null,
    detail: v.decision === "deny" && v.reason === "uninspectable" ? v.detail : null,
    parts: v.parts.map((p) => ({ part: p.part, allowedBy: ref(p.allowedBy) })),
  };
}

function stats() {
  return {
    mode: effectiveMode(),
    features: features(),
    activeRules: countEnabledRules(),
    deniedCalls: countDeniedCalls(),
    tokens: tokenTotals(),
    modeLocked: companyMode() !== undefined,
    // Logged in to an organization that uses rules: rules and rule groups can't be changed here (the API refuses).
    rulesLocked: rulesManaged(),
    // Logged in: traces and pipelines come from the organization, also when it doesn't use rules.
    featuresLocked: managed(),
    // Logged in to an organization that doesn't use rules: the developer turns tracking on locally (Activity and Rules pages).
    companyRulesOff: managed() && !rulesManaged(),
    // Logged in as an admin: rule writes go into the organization.
    isAdmin: rulesManaged() && isAdmin(),
  };
}

function readBody(req: IncomingMessage, maxBody = MAX_BODY): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBody) {
        reject(new HttpError(413, "Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        reject(new HttpError(400, "Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function tokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function parseIdParam(value: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, `Invalid id "${value}"`);
  return id;
}

/** A rule's comment from a request body: trimmed, null when blank. */
function optNote(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Tech stacks from a request body: trimmed, lowercased, deduped; null when none are left. */
function optStacks(v: unknown): string[] | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string"))
    throw new HttpError(400, 'techStacks must be a list of names, e.g. ["npm"]');
  const names = [...new Set(v.map((s: string) => s.trim().toLowerCase()).filter(Boolean))];
  return names.length ? names : null;
}

/** Approval mode from a request body; missing means global. Deny rules can't ask. */
function optApproval(v: unknown, effect: "allow" | "deny"): ApprovalMode {
  const mode = v === undefined || v === null ? "global" : APPROVAL_MODES.find((m) => m === v);
  if (!mode) throw new HttpError(400, `approval must be one of ${APPROVAL_MODES.join(", ")}`);
  if (effect === "deny" && mode !== "global") throw new HttpError(400, "Only allow rules can ask for approval.");
  return mode;
}

// ---------- static files ----------

const PUBLIC_DIR = join(__dirname, "public");
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
};
/** No inline scripts or styles anywhere: everything comes from the files below. */
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Only these paths are served: the page, its stylesheet, its modules and the logos. */
function staticFile(pathname: string): { type: string; body: Buffer } | null {
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  if (!/^(index\.html|styles\.css|js\/[\w-]+\.js|assets\/[\w-]+\.png)$/.test(rel)) return null;
  const file = join(PUBLIC_DIR, rel);
  if (!existsSync(file)) return null;
  return { type: CONTENT_TYPES[rel.slice(rel.lastIndexOf("."))], body: readFileSync(file) };
}

export async function startDashboard(options: DashboardOptions): Promise<Dashboard> {
  // One token per machine, so the browser can remember it.
  let token = options.token ?? getSetting("dashboard:token");
  if (!token) {
    // Insert-if-missing then re-read: two first starts at once agree on one token.
    addSetting("dashboard:token", randomBytes(18).toString("base64url"));
    token = getSetting("dashboard:token") as string;
  }
  let port = options.port;

  // ---------- live feed: one poller for all SSE clients ----------
  const clients = new Set<ServerResponse>();
  let lastId = lastCallId();
  let lastPromptId = lastPromptRowId();
  let lastCompleted = new Date().toISOString();
  let lastStats = "";

  const broadcast = (event: string, data: unknown) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of clients) client.write(payload);
  };

  const poll = () => {
    try {
      const newPrompts = promptsSince(lastPromptId);
      if (newPrompts.length) {
        const groups = newPrompts.map((p) => getPromptGroup(p.prompt_id)).filter((g): g is PromptGroupRow => !!g);
        if (clients.size) broadcast("prompts", groups.map(toPrompt));
        lastPromptId = newPrompts[newPrompts.length - 1].id;
      }
      const fresh = listCallsSince(lastId);
      if (fresh.length) lastId = fresh[fresh.length - 1].id;
      const completed = listCallsCompletedSince(lastCompleted);
      if (completed.length) lastCompleted = completed[completed.length - 1].completed_at ?? lastCompleted;

      const byId = new Map<number, ToolCallRow>();
      for (const row of [...fresh, ...completed]) byId.set(row.id, row);
      if (byId.size && clients.size)
        broadcast(
          "calls",
          [...byId.values()].map((r) => toCall(r))
        );

      const s = JSON.stringify(stats());
      if (s !== lastStats) {
        lastStats = s;
        broadcast("stats", JSON.parse(s));
      }
    } catch {
      // Transient DB errors (locked) are retried on the next tick.
    }
  };
  // The dashboard that agents link to may have been killed, or stopped while this one still runs.
  let closed = false;
  const claimLink = async () => {
    const linked = getSetting("dashboard:port");
    if (linked === String(port) || (linked && (await portInUse(Number(linked))))) return;
    if (!closed) setSetting("dashboard:port", String(port));
  };

  const pollTimer = setInterval(() => {
    poll();
    claimLink().catch((err) => logError("dashboard", err));
  }, options.pollMs ?? 1000);
  const heartbeat = setInterval(() => {
    for (const client of clients) client.write(": ping\n\n");
  }, 15000);

  // ---------- routing ----------
  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const path = url.pathname;
    let m: RegExpMatchArray | null;

    // Logged in: rules and features come from the organization and can't be changed here (testing a call still works).
    // An admin writes rules into the organization, except import and reset, which stay local.
    const ruleWrite =
      method !== "GET" &&
      method !== "HEAD" &&
      /^\/api\/(rules|rule-groups|calls\/\d+\/(allow|remove-deny))/.test(path) &&
      path !== "/api/rules/test";
    if (rulesManaged() && ruleWrite && (!isAdmin() || /^\/api\/rules\/(import|reset)/.test(path)))
      throw new HttpError(403, "Rules are managed by your organization.");

    if (method === "POST" && path === "/api/stop") {
      sendJson(res, 200, { ok: true });
      setImmediate(() => options.onStop?.());
      return;
    }

    if (method === "POST" && path === "/api/logout") {
      logout();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "GET" && path === "/api/company") {
      const config = getSetting("company:config");
      const { api_key: _key, ...provider } = JSON.parse(getSetting("company:provider") ?? "null") ?? {};
      return sendJson(res, 200, {
        managed: managed(),
        rulesManaged: rulesManaged(),
        email: getSetting("auth:email") ?? null,
        version: getSetting("company:version") ? Number(getSetting("company:version")) : null,
        lastSync: getSetting("company:last_sync") ? Number(getSetting("company:last_sync")) : null,
        config: config ? JSON.parse(config) : null,
        skills: JSON.parse(getSetting("company:skills") ?? "[]"),
        mcpServers: JSON.parse(getSetting("company:mcp_servers") ?? "[]"),
        provider: provider.base_url ? provider : null,
      });
    }

    if (method === "GET" && path === "/api/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      res.write(`event: stats\ndata: ${JSON.stringify(stats())}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (method === "GET" && path === "/api/stats") return sendJson(res, 200, stats());
    if (method === "GET" && path === "/api/projects") return sendJson(res, 200, listProjects());
    if (method === "GET" && path === "/api/tokens")
      return sendJson(res, 200, tokenTotals(url.searchParams.get("project") || undefined));

    if (method === "GET" && path === "/api/prompts") {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 40, 1), 200);
      return sendJson(res, 200, listPromptGroups(limit, url.searchParams.get("project") || undefined).map(toPrompt));
    }
    if (method === "GET" && (m = path.match(/^\/api\/prompts\/([^/]+)$/))) {
      const group = getPromptGroup(decodeURIComponent(m[1]));
      if (!group) throw new HttpError(404, "Prompt not found");
      return sendJson(res, 200, toPrompt(group));
    }

    if (method === "GET" && path === "/api/reduction") {
      return sendJson(res, 200, { strategies: listStrategies(), totals: tokenTotals() });
    }
    if (method === "PUT" && (m = path.match(/^\/api\/reduction\/([\w-]+)$/))) {
      const body = await readBody(req);
      if (typeof body.state !== "string") throw new HttpError(400, 'Expected { state: "on" | "off" }');
      setStrategyState(m[1], body.state as StrategyState);
      return sendJson(res, 200, { id: m[1], state: body.state });
    }

    if (method === "GET" && path === "/api/calls") {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 200, 1), 2000);
      return sendJson(
        res,
        200,
        listRecentCalls(limit, url.searchParams.get("project") || undefined).map((r) => toCall(r))
      );
    }
    if (method === "GET" && (m = path.match(/^\/api\/calls\/(\d+)$/))) {
      const row = getCall(parseIdParam(m[1]));
      if (!row) throw new HttpError(404, "Tool call not found");
      return sendJson(res, 200, toCall(row, true));
    }
    if ((m = path.match(/^\/api\/calls\/(\d+)\/allow$/))) {
      const row = getCall(parseIdParam(m[1]));
      if (!row) throw new HttpError(404, "Tool call not found");
      if (method === "GET") return sendJson(res, 200, allowOptions(callRef(row)));
      if (method === "POST") {
        const body = await readBody(req);
        const mode = body.mode ?? "exact";
        let custom: string[] | undefined;
        if (mode === "custom") {
          custom = String(body.rule ?? "")
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean);
          if (custom.length === 0) throw new HttpError(400, "A custom rule needs at least one line");
        } else if (mode !== "exact" && mode !== "broad") {
          throw new HttpError(400, 'mode must be "exact", "broad" or "custom"');
        }
        const group = typeof body.groupId === "number" ? body.groupId : null;
        const note = optNote(body.note);
        const techStacks = optStacks(body.techStacks);
        if (rulesManaged())
          return sendJson(
            res,
            200,
            await addOrgRules(
              pickRules(callRef(row), { broad: mode === "broad", custom }),
              "allow",
              group,
              body.groupKey,
              note,
              techStacks
            )
          );
        return sendJson(res, 200, allowCall(callRef(row), { broad: mode === "broad", custom, group, note, techStacks }));
      }
    }
    if (method === "POST" && (m = path.match(/^\/api\/calls\/(\d+)\/remove-deny$/))) {
      const row = getCall(parseIdParam(m[1]));
      if (!row) throw new HttpError(404, "Tool call not found");
      const options = allowOptions(callRef(row));
      if (options.state !== "denied-by-rule") throw new HttpError(400, "No deny rule blocks this call.");
      const body = await readBody(req);
      return sendJson(res, 200, await removeOrgRule(options.rule.id, { rule: body.rule, effect: "deny" }));
    }

    // Approvals are the developer's own, so these also work while the organization manages the rules.
    if (method === "POST" && (m = path.match(/^\/api\/calls\/(\d+)\/approve$/))) {
      const row = getCall(parseIdParam(m[1]));
      if (!row) throw new HttpError(404, "Tool call not found");
      if (row.decision !== "needs_approval" || !row.approval) throw new HttpError(409, "This call is not waiting for approval.");
      const agent = integrationFor(row.integration);
      if (agent.capabilities.askPrompt) throw new HttpError(409, `${agent.name} asks for this approval in its own prompt.`);
      if (row.approved_at) throw new HttpError(409, "This call is already approved.");
      const rules = parseJsonList(row.approval_rules);
      if (row.approval === "ask_developer_once") for (const rule of rules) saveApproval(rule, row.approval);
      else
        addPass(
          {
            integration: row.integration,
            sessionId: row.session_id ?? "",
            cwd: row.project ?? "",
            toolName: row.tool_name,
            toolInput: parseJsonOrText(row.tool_input),
          },
          rules,
          new Date(Date.now() + PASS_MS).toISOString()
        );
      markApproved(row.id);
      const approved = toCall(getCall(row.id)!);
      broadcast("calls", [approved]);
      return sendJson(res, 200, approved);
    }
    if (method === "GET" && path === "/api/approvals") return sendJson(res, 200, listApprovals());
    if (method === "DELETE" && (m = path.match(/^\/api\/approvals\/([0-9a-f]{64})$/))) {
      if (!deleteApproval(m[1])) throw new HttpError(404, "Approval not found");
      return sendJson(res, 200, { ok: true });
    }

    if (method === "GET" && path === "/api/rules/export") {
      const date = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="viewtower-rules-${date}.json"`,
        "Cache-Control": "no-store",
      });
      res.end(formatRuleFile(exportRules()));
      return;
    }
    if (method === "POST" && path === "/api/rules/import/preview") {
      const body = await readBody(req, IMPORT_MAX_BODY);
      return sendJson(res, 200, previewImport(body.file));
    }
    if (method === "POST" && path === "/api/rules/import") {
      const body = await readBody(req, IMPORT_MAX_BODY);
      const mode = body.mode === "merge" ? "merge" : "replace";
      return sendJson(res, 200, importRules(body.file, mode));
    }
    if (method === "GET" && path === "/api/rules/defaults") return sendJson(res, 200, defaultsStatus());
    if (method === "GET" && path === "/api/rules/defaults/preview") return sendJson(res, 200, previewDefaults());
    if (method === "POST" && path === "/api/rules/reset") {
      const body = await readBody(req);
      return sendJson(res, 200, resetToDefaults(body.mode === "merge" ? "merge" : "replace"));
    }
    if (method === "GET" && path === "/api/rules") return sendJson(res, 200, listRules());
    if (method === "POST" && path === "/api/rules") {
      const body = await readBody(req);
      const effect = body.effect;
      const rule = typeof body.rule === "string" ? body.rule.trim() : "";
      if ((effect !== "allow" && effect !== "deny") || !rule) {
        throw new HttpError(400, 'Expected { effect: "allow" | "deny", rule: "Tool(pattern)", note?, techStacks?, approval? }');
      }
      const note = optNote(body.note);
      const techStacks = optStacks(body.techStacks);
      const approval = optApproval(body.approval, effect);
      const groupId = typeof body.groupId === "number" ? body.groupId : null;
      if (rulesManaged())
        return sendJson(res, 201, await addOrgRules([rule], effect, groupId, body.groupKey, note, techStacks, approval));
      return sendJson(res, 201, { id: addRule(effect, rule, note, "dashboard", groupId, techStacks, approval) });
    }
    if (method === "POST" && path === "/api/rules/test") {
      const body = await readBody(req);
      if (typeof body.call !== "string" || !body.call.trim()) throw new HttpError(400, 'Expected { call: "Bash(...)" }');
      const { toolName, toolInput } = callFromRuleSyntax(body.call);
      const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : process.cwd();
      return sendJson(res, 200, toVerdict(evaluateCall(toolName, toolInput, cwd)));
    }
    if ((m = path.match(/^\/api\/rules\/(\d+)$/))) {
      const id = parseIdParam(m[1]);
      if (method === "PATCH") {
        const body = await readBody(req);
        if (typeof body.enabled !== "boolean" && typeof body.groupId !== "number" && typeof body.approval !== "string")
          throw new HttpError(400, "Expected { enabled: boolean }, { groupId: number } or { approval: string }");
        let approval: ApprovalMode | undefined;
        if (body.approval !== undefined) {
          const rule = getRule(id);
          if (!rule) throw new HttpError(404, "Rule not found");
          approval = optApproval(body.approval, rule.effect);
        }
        if (rulesManaged()) {
          if (typeof body.enabled === "boolean") throw new HttpError(403, "Rules are managed by your organization.");
          const groupId = typeof body.groupId === "number" ? body.groupId : undefined;
          return sendJson(res, 200, await updateOrgRule(id, body, { groupId, groupKey: body.groupKey, approval }));
        }
        if (approval && !setRuleApproval(id, approval)) throw new HttpError(404, "Rule not found");
        if (typeof body.groupId === "number" && !moveRule(id, body.groupId)) throw new HttpError(404, "Rule not found");
        if (typeof body.enabled === "boolean" && !setRuleEnabled(id, body.enabled)) throw new HttpError(404, "Rule not found");
        return sendJson(res, 200, { ok: true });
      }
      if (method === "DELETE") {
        if (rulesManaged()) return sendJson(res, 200, await removeOrgRule(id, await readBody(req)));
        if (!removeRule(id)) throw new HttpError(404, "Rule not found");
        return sendJson(res, 200, { ok: true });
      }
    }

    if (method === "GET" && path === "/api/rule-groups") return sendJson(res, 200, listGroups());
    if (method === "POST" && path === "/api/rule-groups") {
      const body = await readBody(req);
      if (typeof body.title !== "string" || !body.title.trim())
        throw new HttpError(400, 'Expected { title: "...", description? }');
      const description = typeof body.description === "string" ? body.description : null;
      if (rulesManaged()) return sendJson(res, 201, await createOrgGroup(body.title, description));
      return sendJson(res, 201, { id: addGroup(body.title, description, "dashboard") });
    }
    if ((m = path.match(/^\/api\/rule-groups\/(\d+)$/))) {
      const id = parseIdParam(m[1]);
      if (method === "PATCH") {
        const body = await readBody(req);
        const patch: { title?: string; description?: string | null; enabled?: boolean } = {};
        if (typeof body.title === "string") patch.title = body.title;
        if (typeof body.description === "string" || body.description === null) patch.description = body.description;
        if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
        if (rulesManaged()) {
          if (patch.enabled !== undefined) throw new HttpError(403, "Rules are managed by your organization.");
          if (!Object.keys(patch).length) throw new HttpError(400, "Expected { title?, description? }");
          return sendJson(res, 200, await updateOrgGroup(id, body.key, patch));
        }
        if (!Object.keys(patch).length) throw new HttpError(400, "Expected { title?, description?, enabled? }");
        if (!updateGroup(id, patch)) throw new HttpError(404, "Rule group not found");
        return sendJson(res, 200, { ok: true });
      }
      if (method === "DELETE") {
        if (rulesManaged()) return sendJson(res, 200, await removeOrgGroup(id, (await readBody(req)).key));
        if (!removeGroup(id)) throw new HttpError(404, "Rule group not found");
        return sendJson(res, 200, { ok: true });
      }
    }

    if (path === "/api/mode") {
      if (method === "GET") return sendJson(res, 200, { mode: effectiveMode() });
      if (method === "PUT") {
        if (companyMode()) throw new HttpError(403, "Mode is managed by your organization.");
        const body = await readBody(req);
        if (!MODES.includes(body.mode as Mode)) throw new HttpError(400, `mode must be one of ${MODES.join(", ")}`);
        setMode(body.mode as Mode);
        return sendJson(res, 200, { mode: body.mode });
      }
    }

    if (path === "/api/features" && method === "PUT") {
      const body = await readBody(req);
      if (!FEATURES.includes(body.feature as Feature) || typeof body.on !== "boolean")
        throw new HttpError(400, `Expected { feature: ${FEATURES.join(" | ")}, on: boolean }`);
      // Traces and pipelines come from the company config; token savings stay the developer's choice.
      if (managed() && body.feature !== "tokenSavings") throw new HttpError(403, "Rules are managed by your organization.");
      setFeature(body.feature as Feature, body.on);
      return sendJson(res, 200, { features: features() });
    }

    if (path === "/api/stacks") {
      if (method === "GET") {
        const off = disabledStacks();
        return sendJson(res, 200, { stacks: listStacks().map((name) => ({ name, on: !off.has(name) })) });
      }
      if (method === "PUT") {
        const body = await readBody(req);
        if (typeof body.name !== "string" || !listStacks().includes(body.name) || typeof body.on !== "boolean")
          throw new HttpError(400, "Expected { name: <stack>, on: boolean }");
        setStackEnabled(body.name, body.on);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (path === "/api/pipelines" && method === "POST") {
      const body = await readBody(req);
      // Only projects the gateway has seen: the dashboard must not write into arbitrary folders.
      if (!listProjects().some((p) => p.project === body.project)) throw new HttpError(400, "Unknown project");
      return sendJson(res, 200, { setUp: setUpPipelines(body.project as string) });
    }

    throw new HttpError(404, "Not found");
  }

  const server = createServer(async (req, res) => {
    try {
      const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      if (!allowedHosts.includes(req.headers.host ?? "")) throw new HttpError(403, "Forbidden host");
      const origin = req.headers.origin;
      if (origin && !allowedHosts.some((h) => origin === `http://${h}`)) throw new HttpError(403, "Forbidden origin");

      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      // The page and its static files. No token needed: they carry no data (the page asks the API).
      const file = staticFile(url.pathname);
      if (file) {
        res.writeHead(200, {
          "Content-Type": file.type,
          "Cache-Control": "no-store",
          "Content-Security-Policy": CSP,
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(file.body);
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        // EventSource cannot send headers, so the stream alone takes the token as a query parameter.
        const given =
          (req.headers["x-gateway-token"] as string | undefined) ??
          (url.pathname === "/api/stream" ? (url.searchParams.get("token") ?? undefined) : undefined);
        if (!given || !tokensEqual(given, token)) throw new HttpError(401, "Missing or invalid token");
        await handleApi(req, res, url);
        return;
      }

      throw new HttpError(404, "Not found");
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
      // Service errors keep the service's status (e.g. 409 duplicate rule). A service 401 is not this dashboard's
      // token (the page would forget it), so it is 400. Other errors are the client's.
      if (err instanceof Error) {
        const status = (err as { status?: number }).status;
        return sendJson(res, status && status !== 401 ? status : 400, { error: err.message });
      }
      sendJson(res, 500, { error: "Internal error" });
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (err) {
    clearInterval(pollTimer);
    clearInterval(heartbeat);
    throw err;
  }
  const address = server.address();
  if (address && typeof address === "object") port = address.port;
  setSetting("dashboard:port", String(port)); // the approval link for agents points here

  // Every 5 minutes, never throws. With Codex hooks a sync (activity, then the company content; a download only when
  // its version changed): Codex syncs only when a chat sends its first message. Otherwise leftover activity only.
  const filesAgent = () => codex.hooksInstalled() || opencode.hooksInstalled();
  const syncTimer = setInterval(
    () => void (filesAgent() ? maybeSync({ hooksInstalled: () => true }) : maybeUploadActivity()),
    5 * 60_000
  );

  return {
    server,
    port,
    token,
    url: `http://127.0.0.1:${port}/?token=${token}`,
    close: () =>
      new Promise<void>((resolve) => {
        closed = true;
        clearInterval(pollTimer);
        clearInterval(heartbeat);
        clearInterval(syncTimer);
        for (const client of clients) client.end();
        clients.clear();
        if (getSetting("dashboard:port") === String(port)) deleteSettings("dashboard:port");
        server.close(() => resolve());
      }),
  };
}
