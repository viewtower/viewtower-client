import { createHash } from "node:crypto";
import type { ApprovalMode, ToolCall } from "../../entities/tool-call";
import { sql } from "../database";

// Tables rule_approvals ("ask once" rules the developer approved) and approval_passes (one exact call the developer
// approved in the dashboard). Both are local: a company sync never touches them.

export interface RuleApprovalRow {
  key: string;
  rule: string;
  mode: ApprovalMode;
  approved_at: string;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** An edited rule or mode gets another key, so it asks again. */
export function approvalKey(rule: string, mode: ApprovalMode): string {
  return sha256(`${rule}\n${mode}`);
}

export function saveApproval(rule: string, mode: ApprovalMode): void {
  sql(`INSERT OR IGNORE INTO rule_approvals (key, rule, mode, approved_at) VALUES (?, ?, ?, ?)`).run(
    approvalKey(rule, mode),
    rule,
    mode,
    new Date().toISOString()
  );
}

export function listApprovals(): RuleApprovalRow[] {
  return sql(`SELECT * FROM rule_approvals ORDER BY approved_at DESC`).all() as unknown as RuleApprovalRow[];
}

export function deleteApproval(key: string): boolean {
  return sql(`DELETE FROM rule_approvals WHERE key = ?`).run(key).changes > 0;
}

type PassCall = Pick<ToolCall, "integration" | "sessionId" | "cwd" | "toolName" | "toolInput">;

/** The exact call in its session and project, whatever the order of the input's keys. */
function callHash(call: PassCall): string {
  const { integration = "claude", sessionId, cwd, toolName, toolInput } = call;
  const canonical = JSON.stringify([integration, sessionId, cwd, toolName, toolInput], (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value
  );
  return sha256(canonical);
}

export function addPass(call: PassCall, rules: string[], expiresAt: string): void {
  sql(`DELETE FROM approval_passes WHERE expires_at <= ?`).run(new Date().toISOString());
  sql(`INSERT OR REPLACE INTO approval_passes (input_hash, rules, expires_at) VALUES (?, ?, ?)`).run(
    callHash(call),
    JSON.stringify(rules),
    expiresAt
  );
}

/** Uses up the pass for this exact call, if there is a valid one. */
export function consumePass(call: PassCall, rules: string[]): boolean {
  return (
    sql(`DELETE FROM approval_passes WHERE input_hash = ? AND rules = ? AND expires_at > ?`).run(
      callHash(call),
      JSON.stringify(rules),
      new Date().toISOString()
    ).changes > 0
  );
}
