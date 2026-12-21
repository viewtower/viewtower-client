import type { CallDecision, ToolCall } from "../../entities/tool-call";
import type { Mode } from "../settings";
import type { Found } from "./matching/engine";
import { denyMessage } from "./messages";
import { evaluateCall } from "./rules";

// Tool security: is this tool call allowed by the rules? Unlisted calls are denied too.

export interface SecurityCheck {
  decision: CallDecision;
  /** The rule that decided (the deny rule, or the allow rule that covered the call). */
  ruleId: number | null;
  /** What the agent is told when the call is denied (enforce mode only). */
  message: string | null;
  /** Why the scripts could not be inspected, when that denied the call. */
  inspectError: string | null;
  /** The script, wildcard or search that a deny rule matched, when that denied the call. */
  found: Found | null;
}

export function checkToolSecurity(call: ToolCall, mode: Exclude<Mode, "off">): SecurityCheck {
  const verdict = evaluateCall(call.toolName, call.toolInput, call.cwd);
  if (verdict.decision === "allow") {
    return {
      decision: "allowed",
      ruleId: verdict.parts[0]?.allowedBy?.id ?? null,
      message: null,
      inspectError: null,
      found: null,
    };
  }
  const ruleId = verdict.reason === "rule" ? verdict.rule.id : null;
  const inspectError = verdict.reason === "uninspectable" ? verdict.detail : null;
  const found = verdict.reason === "rule" ? (verdict.found ?? null) : null;
  if (mode === "enforce") {
    return { decision: "denied", ruleId, message: denyMessage(call.toolName, verdict), inspectError, found };
  }
  return { decision: "would_deny", ruleId, message: null, inspectError, found };
}
