import type { Found, Verdict } from "./matching/engine";
import { dashboardUrl } from "../../dashboard/autostart";
import { rulesManaged } from "../company/session";

// Text returned to the agent session as the deny reason when a call is denied.

function nextSteps(): string {
  // Logged in to an organization that uses rules: it sets them, so the user can't add one locally.
  const allow = rulesManaged()
    ? "ask their organization to change the rules (they are set centrally)"
    : "allow it from the Activity page of the viewtower dashboard, then ask you to retry";
  return [
    "Only the user can allow this. An agent permission prompt would not help.",
    "",
    "Decide how to proceed:",
    "- If you can still finish the task without this call (a different, allowed approach, or by skipping this optional step), continue and mention the denied call in your final summary.",
    "- If you really need it, stop and ask the user. Tell them viewtower denied this call and show them the exact command or action. " +
      `They can run it themselves and share the result with you (in Claude Code by typing \`! <command>\`), or ${allow}.`,
    "- Do not try to achieve the same effect another way (a different command, a script, or another tool). That would bypass the policy.",
  ].join("\n");
}

/** Where a deny rule matched outside the command text. */
function foundLine(found: Found): string {
  if (found.kind === "script") return `Found in script \`${found.file}\`: \`${found.value}\`.`;
  if (found.kind === "wildcard") return `The wildcard expands to \`${found.value}\`.`;
  return `The search would read \`${found.value}\`. Search a narrower folder instead.`;
}

function describeCall(toolName: string, verdict: Verdict): string {
  return verdict.subject ? `${toolName}: \`${verdict.subject.value}\`` : `the ${toolName} tool`;
}

export function denyMessage(toolName: string, verdict: Verdict): string {
  if (verdict.decision !== "deny") return "";

  if (verdict.reason === "rule") {
    const note = verdict.rule.note ? ` (${verdict.rule.note})` : "";
    const policy = verdict.rule.group_title ? `Policy: ${verdict.rule.group_title}.` : "";
    return [
      `⛔ Denied by the viewtower: ${describeCall(toolName, verdict)}`,
      ...(policy ? [policy] : []),
      `It matches deny rule #${verdict.rule.id} \`${verdict.rule.rule}\`${note}.`,
      ...(verdict.found ? [foundLine(verdict.found)] : []),
      "",
      nextSteps(),
    ].join("\n");
  }

  if (verdict.reason === "uninspectable") {
    return [
      `⛔ Denied by the viewtower: ${describeCall(toolName, verdict)}`,
      `The script could not be inspected: ${verdict.detail}.`,
      'If the script is trusted, the user can switch off "Script inspection" in the dashboard settings.',
      "",
      nextSteps(),
    ].join("\n");
  }

  const parts =
    verdict.subject?.kind === "command" && verdict.uncovered.length > 0
      ? `No allow rule covers: ${verdict.uncovered.map((p) => `\`${p}\``).join(", ")}.`
      : "No allow rule covers this tool call.";
  return [`⛔ Denied by the viewtower: ${describeCall(toolName, verdict)}`, parts, "", nextSteps()].join("\n");
}

/** Shown in the agent's own permission prompt. */
export function askReason(rules: string[]): string {
  const list = rules.map((r) => `"${r}"`).join(", ");
  return rules.length > 1 ? `Rules ${list} require developer approval.` : `Rule ${list} requires developer approval.`;
}

/** For agents without a permission prompt for hooks: the call is denied until the developer approves it in the dashboard. */
export function approvalMessage(toolName: string, verdict: Extract<Verdict, { decision: "ask" }>): string {
  return [
    `⏸ Waiting for developer approval: ${describeCall(toolName, verdict)}`,
    askReason(verdict.rules.map((r) => r.rule)),
    "",
    `Stop and ask the user to approve this call on the Activity page of the viewtower dashboard: ${dashboardUrl()}#calls`,
    verdict.mode === "ask_developer"
      ? "Once they confirm, retry the same call with exactly the same input. The approval is for this one call and lasts 10 minutes."
      : "Once they confirm, retry the same call.",
    "Do not approve it yourself, and do not try to achieve the same effect another way. That would bypass the policy.",
  ].join("\n");
}

export function gatewayErrorMessage(): string {
  return [
    "⛔ Denied by the viewtower: the gateway could not check this call (internal error), so it was blocked for safety.",
    "Do not try to achieve the same effect another way.",
  ].join("\n");
}
