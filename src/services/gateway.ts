import type { ToolCall, ToolResult } from "../entities/tool-call";
import { logError } from "../helpers/errors";
import { emitEvent } from "./activity/events";
import { saveApproval } from "../storage/tables/rule-approvals";
import { completeCall, insertCall } from "../storage/tables/tool-calls";
import { forgetContext, reduceToolResult, type ReduceResult } from "./reduction";
import { inputTokens } from "./reduction/adapters";
import { effectiveMode, features, getMode, modeOverride } from "./settings";
import { checkToolSecurity, type SecurityCheck } from "./tool-security";
import { askReason, gatewayErrorMessage } from "./tool-security/messages";
import { traceToolCall } from "./trace/handler";

// The gateway workflow, independent of any agent. Mode "off" skips all of it: nothing is checked, recorded,
// shortened or traced.
//
//   before a tool call:  1. tool security                          → may block the call, or ask the developer
//                        2. log the call
//   after a tool call:   1. result reduction (feature tokenSavings) → may shrink the result
//                        2. log result and token figures
//                        3. trace what the agent wrote into the project (.viewtower/traces; feature traces,
//                           and feature pipelines for the CI report setup on a project's first trace)
//   context reset:       forget what the agent had already read
//
// Entry points (Claude Code hooks, ...) translate their payloads into a ToolCall and back.

export interface BeforeToolCall {
  /** Set when the call must not run: the message for the agent. */
  block?: string;
  /** Set when the agent must ask the developer first (askPrompt agents only): the reason shown in its prompt. */
  ask?: string;
}

export interface AfterToolCall {
  /** Set when the agent should get a shortened result (same shape as the original). */
  updatedResponse?: unknown;
}

export interface GatewayCapabilities {
  replaceOutput?: boolean;
  /** The agent can show its own permission prompt for a call when the hook asks for it. */
  askPrompt?: boolean;
}

export function beforeToolCall(call: ToolCall, capabilities: GatewayCapabilities = {}): BeforeToolCall {
  const mode = effectiveMode();
  if (mode === "off") return {};

  // 1. Tool security
  const check = checkToolSecurity(call, mode);
  if (check.approval && capabilities.askPrompt) {
    record(call, check);
    return { ask: askReason(check.approval.rules) };
  }
  if (check.decision === "denied" || check.decision === "needs_approval") {
    record(call, check);
    return { block: check.message ?? gatewayErrorMessage() };
  }

  // 2. Log
  record(call, check);
  // No "allow" is ever returned: the agent's own permission prompts still apply. The gateway only tightens.
  return {};
}

/**
 * The gateway itself failed before a call. In enforce mode the call is denied (fail closed);
 * otherwise it runs. If even the mode can't be read, enforce is assumed.
 */
export function beforeToolCallFailed(err: unknown): BeforeToolCall {
  logError("before-tool-call", err);
  let mode = modeOverride();
  if (!mode) {
    try {
      mode = getMode();
    } catch {
      mode = "enforce";
    }
  }
  return mode === "enforce" ? { block: gatewayErrorMessage() } : {};
}

export function afterToolCall(call: ToolCall, result: ToolResult, capabilities: GatewayCapabilities = {}): AfterToolCall {
  if (effectiveMode() === "off") return {};

  // 1. Result reduction. A broken strategy must never cost the agent its tool output.
  let reduced: ReduceResult | null = null;
  try {
    reduced = reduceToolResult(call, result.response, capabilities.replaceOutput !== false && features().tokenSavings);
  } catch (err) {
    logError("reduce", err);
  }

  // 2. Log
  const approved = completeCall({
    integration: call.integration,
    toolUseId: call.toolUseId,
    sessionId: call.sessionId,
    project: call.cwd,
    toolName: call.toolName,
    toolInput: call.toolInput,
    toolResult: result.response,
    promptId: call.promptId,
    transcriptPath: call.transcriptPath,
    agentId: call.agentId ?? null,
    durationMs: typeof result.durationMs === "number" ? result.durationMs : null,
    inputTokens: inputTokens(call.toolInput),
    resultTokens: reduced?.resultTokens ?? null,
    resultTokensAfter: reduced?.resultTokensAfter ?? null,
    reduction: reduced?.breakdown.length ? reduced.breakdown : undefined,
    reducedResult: reduced?.response,
    askPrompt: capabilities.askPrompt,
  });
  if (approved?.mode === "ask_developer_once") for (const rule of approved.rules) saveApproval(rule, approved.mode);
  emitEvent({ type: "post", toolUseId: call.toolUseId, sessionId: call.sessionId, toolName: call.toolName });

  // 3. Trace. Like reduction, a failure here must never affect the tool call.
  try {
    const on = features();
    if (on.traces) traceToolCall(call, { pipelines: on.pipelines });
  } catch (err) {
    logError("trace", err);
  }

  return {
    ...(reduced?.response !== undefined ? { updatedResponse: reduced.response } : {}),
  };
}

export function onContextReset(sessionId: string): void {
  forgetContext(sessionId);
}

function record(call: ToolCall, check: SecurityCheck): void {
  insertCall({
    integration: call.integration,
    toolUseId: call.toolUseId,
    sessionId: call.sessionId,
    project: call.cwd,
    toolName: call.toolName,
    toolInput: call.toolInput,
    promptId: call.promptId,
    transcriptPath: call.transcriptPath,
    agentId: call.agentId ?? null,
    inputTokens: inputTokens(call.toolInput),
    decision: check.decision,
    ruleId: check.ruleId,
    inspectError: check.inspectError,
    found: check.found,
    approval: check.approval,
  });
  emitEvent({
    type: "pre",
    toolUseId: call.toolUseId,
    sessionId: call.sessionId,
    toolName: call.toolName,
    decision: check.decision,
    ruleId: check.ruleId,
  });
}
