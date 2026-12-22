import type { Approval, CallDecision, ToolCall } from "../../entities/tool-call";
import { consumePass } from "../../storage/tables/rule-approvals";
import type { Mode } from "../settings";
import type { Found } from "./matching/engine";
import { approvalMessage, denyMessage } from "./messages";
import { evaluateCall } from "./rules";

// Tool security: is this tool call allowed by the rules? Unlisted calls are denied too.

export interface SecurityCheck {
  decision: CallDecision;
  /** The rule that decided (the deny rule, or the allow rule that covered the call). */
  ruleId: number | null;
  /** What the agent is told when the call is denied or needs approval (enforce mode only). */
  message: string | null;
  /** Why the scripts could not be inspected, when that denied the call. */
  inspectError: string | null;
  /** The script, wildcard or search that a deny rule matched, when that denied the call. */
  found: Found | null;
  /** The rules that ask for the developer's approval, when the call needs it. */
  approval: Approval | null;
}

export function checkToolSecurity(call: ToolCall, mode: Exclude<Mode, "off">): SecurityCheck {
  const verdict = evaluateCall(call.toolName, call.toolInput, call.cwd);
  const asking = verdict.decision === "ask" ? verdict.rules.map((r) => r.rule) : [];
  if (verdict.decision === "ask" && mode === "enforce" && !consumePass(call, asking)) {
    return {
      decision: "needs_approval",
      ruleId: verdict.rules[0].id,
      message: approvalMessage(call.toolName, verdict),
      inspectError: null,
      found: null,
      approval: { rules: asking, mode: verdict.mode },
    };
  }
  if (verdict.decision !== "deny") {
    return {
      decision: "allowed",
      ruleId: verdict.parts[0]?.allowedBy?.id ?? null,
      message: null,
      inspectError: null,
      found: null,
      approval: null,
    };
  }
  const ruleId = verdict.reason === "rule" ? verdict.rule.id : null;
  const inspectError = verdict.reason === "uninspectable" ? verdict.detail : null;
  const found = verdict.reason === "rule" ? (verdict.found ?? null) : null;
  if (mode === "enforce") {
    return { decision: "denied", ruleId, message: denyMessage(call.toolName, verdict), inspectError, found, approval: null };
  }
  return { decision: "would_deny", ruleId, message: null, inspectError, found, approval: null };
}
