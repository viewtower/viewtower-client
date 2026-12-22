// Formatting helpers and the pieces of a call row (tokens, decision, reason).
import { $, esc, state } from "./core.js";

// ---------- formatting ----------
export const fmtTok = (n) => {
  n = Number(n) || 0;
  if (n < 1000) return String(n);
  if (n < 1e6) return (n / 1000).toFixed(n < 1e4 ? 1 : 0).replace(/\.0$/, "") + "k";
  return (n / 1e6).toFixed(n < 1e7 ? 2 : 1).replace(/\.?0+$/, "") + "M";
};
export const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
export const fmtTime = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return (today ? "" : d.toLocaleDateString() + " ") + d.toLocaleTimeString();
};
export const baseName = (p) =>
  p
    ? String(p)
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop()
    : "";
export const decisionLabel = {
  allowed: "Allowed",
  denied: "Denied",
  would_deny: "Denied",
  needs_approval: "Needs approval",
  approved: "Approved",
  observed: "Observed",
};
/** Approval modes of an allow rule, as shown in the selects and pills. */
export const APPROVAL_LABELS = { global: "No approval", ask_developer: "Ask every time", ask_developer_once: "Ask once" };
export const decisionBadge = (d) =>
  `<span class="badge b-${decisionLabel[d] ? d : "other"}">${esc(decisionLabel[d] || d || "?")}</span>`;

// ---------- why a call was allowed or blocked ----------
export const isBlocked = (c) => c.decision === "denied" || c.decision === "would_deny";
/** Disables a control while the organization manages the rules and this user can't write them, with the reason as its tooltip. */
export const lockedAttrs = () => (state.stats?.rulesLocked && !state.stats?.isAdmin ? ` disabled title="${LOCKED_HINT}"` : "");
/** Organization-managed admin: rule writes go into the organization. */
export const orgAdmin = () => !!state.stats?.rulesLocked && !!state.stats?.isAdmin;
export const LOCKED_HINT = "Managed by your organization. Change it in the portal.";
const allowButton = () => {
  if (!state.stats?.rulesLocked)
    return `<div><button class="btn sm primary" type="button" data-allow>Allow this call…</button></div>`;
  if (!state.stats.isAdmin) return `<div class="muted">Ask your org admin to allow this!</div>`;
  return `<div><button class="btn sm primary" type="button" data-allow>Add rule to organization…</button></div>`;
};

/** Approves a call that waits for the developer; approvals are the developer's own, also under an organization. */
export const approveButton = (c) =>
  c.decision === "needs_approval" && !c.approval?.inAgent && !c.approval?.approvedAt
    ? `<button class="btn sm primary" type="button" data-approve="${c.id}">Approve</button>`
    : "";
/** The badge of a call: one approved in the dashboard no longer needs approval. */
export const callBadge = (c) => decisionBadge(c.approval?.approvedAt ? "approved" : c.decision);
const askingRules = (c, show) => {
  const rules = c.approval?.rules ?? [];
  return rules.length > 1
    ? `Rules ${rules.map(show).join(", ")} require developer approval`
    : `Rule ${rules.map(show).join("")} requires developer approval`;
};

/** What a deny rule matched outside the command, in short (plain text). */
export const foundShort = (f) =>
  f.kind === "script" ? `in ${f.file}: ${f.value}` : f.kind === "wildcard" ? `expands to ${f.value}` : `reads ${f.value}`;

/** What a deny rule matched outside the command, in full (HTML). */
export function foundLine(f) {
  if (f.kind === "script") return `Found in script <code>${esc(f.file)}</code>: <code>${esc(f.value)}</code>`;
  if (f.kind === "wildcard") return `The wildcard expands to <code>${esc(f.value)}</code>`;
  return `The search would read <code>${esc(f.value)}</code>`;
}

/** Plain-text reason, used as a tooltip. */
export function reasonTitle(c) {
  if (c.decision === "needs_approval") return askingRules(c, (r) => r);
  const r = c.reason;
  if (!r) return "";
  if (r.kind === "uninspectable") return `The script could not be inspected: ${r.detail}`;
  if (r.kind === "rule") {
    const what = r.deleted ? `${r.rule ?? `rule #${r.ruleId}`} (deleted since)` : `${r.effect} rule #${r.ruleId}: ${r.rule}`;
    return (
      (r.group ? `${r.group}\n` : "") +
      (r.effect === "allow" ? "Allowed by " : "Denied by ") +
      what +
      (r.note ? ` (${r.note})` : "") +
      (r.found ? `\n${foundShort(r.found)}` : "")
    );
  }
  return "No allow rule covers this call";
}

/** One small line under the decision badge, only for blocked calls. */
export function reasonShort(c) {
  const r = c.reason;
  if (!r || !isBlocked(c)) return "";
  if (r.kind === "uninspectable") return '<div class="reason">could not inspect</div>';
  if (r.kind === "rule") {
    const found = r.found ? `<div class="reason">${esc(foundShort(r.found))}</div>` : "";
    return `<div class="reason mono">${r.deleted ? `${esc(r.rule ?? `rule #${r.ruleId}`)} (deleted)` : esc(r.rule)}</div>${found}`;
  }
  return '<div class="reason">no allow rule</div>';
}

/** Full explanation in the call details. */
export function reasonLong(c) {
  if (c.decision === "needs_approval") {
    const hint = c.approval?.inAgent
      ? "The agent asks for this in its own permission prompt."
      : c.approval?.approvedAt
        ? `Approved ${esc(fmtTime(c.approval.approvedAt))}. Ask the agent to retry.`
        : c.approval?.mode === "ask_developer_once"
          ? "Approving is remembered on this machine. Then ask the agent to retry."
          : "Approving lets this exact call through once, in the same session, within 10 minutes. Then ask the agent to retry.";
    return `<div class="reason-box unlisted"><div><b>${askingRules(c, (r) => `<code>${esc(r)}</code>`)}</b></div>
      <div class="muted">${hint}</div>
      <div>${approveButton(c)}</div></div>`;
  }
  const r = c.reason;
  if (!r) return "";
  if (r.kind === "rule" && r.effect === "allow") {
    return `<div class="muted note-line">Allowed by rule #${r.ruleId} <code>${esc(r.rule ?? "deleted since")}</code>${r.group ? ` · ${esc(r.group)}` : ""}</div>`;
  }
  if (r.kind === "uninspectable") {
    return `<div class="reason-box unlisted"><div><b>Denied: the script could not be inspected (${esc(r.detail)})</b></div>
      <div class="muted">Switch off Script inspection in the Settings if the script is trusted.</div>
      ${allowButton()}</div>`;
  }
  if (r.kind === "rule") {
    return `<div class="reason-box deny"><div><b>${c.decision === "would_deny" ? "Denied" : "Denied"}${r.group ? `: ${esc(r.group)}` : ` by deny rule #${r.ruleId}`}</b></div>
      ${r.deleted ? `<div class="muted">${r.rule ? `Deny rule <code>${esc(r.rule)}</code>` : "This rule"} has been deleted since.</div>` : `<div>Deny rule #${r.ruleId} <code>${esc(r.rule)}</code>${r.note ? ` · ${esc(r.note)}` : ""}</div>`}
      ${r.found ? `<div>${foundLine(r.found)}</div>` : ""}
      ${allowButton()}</div>`;
  }
  return `<div class="reason-box unlisted"><div><b>${c.decision === "would_deny" ? "Denied" : "Denied"}: no allow rule covers this call</b></div>
    ${allowButton()}</div>`;
}

/** Result tokens of a call, with the reduction ("12.3k → 4.1k −66%"). */
export function tokenCell(c) {
  const t = c.tokens || {};
  if (t.result == null) return '<span class="muted">—</span>';
  const saved = (t.result || 0) - (t.resultAfter ?? t.result);
  const title =
    `Agent wrote ${fmtTok(t.input)} tokens for this call · result ${fmtTok(t.result)} tokens` +
    (saved > 0 ? ` · Agent received ${fmtTok(t.resultAfter)}` : "");
  return (
    `<span class="tok" title="${esc(title)}">${fmtTok(t.result)}` +
    (saved > 0
      ? ` <span class="after">→ ${fmtTok(t.resultAfter)}</span> <span class="saved">−${pct(saved, t.result)}%</span>`
      : "") +
    "</span>"
  );
}

/** "mcp__claude-in-chrome__browser_batch" -> "claude-in-chrome · browser_batch". */
export const toolLabel = (name) => {
  const m = /^mcp__(.+)__([^_].*)$/.exec(name || "");
  return m ? `${m[1]} · ${m[2]}` : name || "?";
};

export function callRow(c) {
  const status =
    c.decision === "denied"
      ? "denied"
      : c.decision === "needs_approval"
        ? approveButton(c)
        : c.completedAt
          ? c.durationMs != null
            ? `${(c.durationMs / 1000).toFixed(1)}s`
            : "completed"
          : "running…";
  // Grep/Glob summaries are "Path: …\nArg: …"; other summaries (multi-line shell commands) stay one line.
  const lines = c.tool === "Grep" || c.tool === "Glob" ? c.summary.split("\n") : [c.summary];
  return `<tr data-id="${c.id}" class="${c._new ? "new" : ""}">
    <td class="time mono">${esc(fmtTime(c.startedAt || c.completedAt))}</td>
    <td class="tool" title="${esc(c.tool)}">${esc(toolLabel(c.tool))}${c.agentId ? ' <span class="pill" title="Called by a sub-agent">agent</span>' : ""}</td>
    <td class="summary" title="${esc(c.summary)}">${c.description ? `<div class="call-desc">${esc(c.description)}</div>` : ""}${lines.map((l) => `<div class="call-cmd mono">${esc(l)}</div>`).join("")}</td>
    <td>${tokenCell(c)}</td>
    <td title="${esc(reasonTitle(c))}">${callBadge(c)}${reasonShort(c)}</td>
    <td class="status">${status}</td></tr>`;
}

export const strategyTitle = (id) => (state.strategies.find((s) => s.id === id) || {}).title || id;
