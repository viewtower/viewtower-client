// Agent-neutral description of a tool call. Entry points (e.g. the Claude Code hooks) translate
// their own payloads into these types; the services only ever see these.

export interface ToolCall {
  integration?: string;
  toolUseId: string;
  toolName: string;
  toolInput: unknown;
  /** Working directory of the session (the project). */
  cwd: string;
  sessionId: string;
  /** The user prompt this call belongs to, when the agent reports it. */
  promptId?: string;
  /** Set when a sub-agent made the call. */
  agentId?: string;
  /** Where the agent keeps its session transcript, when it has one. */
  transcriptPath?: string;
  /** The model that made the call, when known (set for calls that have finished). */
  model?: string;
}

export interface ToolResult {
  /** The tool's result, in the tool's own shape. */
  response: unknown;
  durationMs?: number | null;
}

/** What the gateway decided for a call: allowed, denied, denied (monitor mode), or waiting for the developer's approval. */
export type CallDecision = "allowed" | "denied" | "would_deny" | "needs_approval";

/** Whether an allow rule needs the developer's approval: never, on every call, or once per rule. */
export const APPROVAL_MODES = ["global", "ask_developer", "ask_developer_once"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

/** The rules that asked for approval (their text), and how. */
export interface Approval {
  rules: string[];
  mode: ApprovalMode;
}
