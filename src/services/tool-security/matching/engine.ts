import type { ApprovalMode } from "../../../entities/tool-call";
import { extractSubject, parseRule, ruleMatches, toolMatches, type MatchContext, type ParsedRule, type Subject } from "./pattern";
import { normalizeCommand, splitCommand, stripHeredocBodies } from "./shell";
import { grepToolHit, isDirectory, searchHit, wildcardHit, type GapHit } from "./paths";
import { scriptHit, splitArgs } from "./script";
import { resolve } from "node:path";

export interface Rule {
  id: number;
  effect: "allow" | "deny";
  rule: string;
  note: string | null;
  /** Title of the rule's group, the policy in plain words. */
  group_title?: string | null;
  /** Allow rules only; missing means "global" (no approval needed). */
  approval?: ApprovalMode;
}

export interface CallContext {
  toolName: string;
  toolInput: unknown;
  cwd: string;
  home: string;
  /** Check the content of the scripts a command runs against the deny rules. Off by default. */
  inspectScripts?: boolean;
  /** Wildcard and recursive-search checks. On by default. */
  fsChecks?: boolean;
}

export interface PartResult {
  part: string;
  allowedBy: Rule | null;
  /** Every matching allow rule that needs the developer's approval. */
  asking: Rule[];
}

/** A deny hit outside the command text: what the rule matched, and where it was found. */
export interface Found {
  file?: string;
  value: string;
  kind: "script" | "wildcard" | "search";
}

export type Verdict =
  | { decision: "allow"; subject: Subject | null; parts: PartResult[] }
  | { decision: "ask"; rules: Rule[]; mode: ApprovalMode; subject: Subject | null; parts: PartResult[] }
  | {
      decision: "deny";
      reason: "rule";
      rule: Rule;
      matched: string | null;
      found?: Found;
      subject: Subject | null;
      parts: PartResult[];
    }
  | {
      decision: "deny";
      reason: "unlisted";
      uncovered: string[];
      subject: Subject | null;
      parts: PartResult[];
      evaluatedToolName?: string;
    }
  | { decision: "deny"; reason: "uninspectable"; detail: string; subject: Subject | null; parts: PartResult[] };

interface CompiledRule {
  rule: Rule;
  parsed: ParsedRule;
}

const parsedCache = new Map<string, ParsedRule | null>();

function compile(rules: Rule[]): CompiledRule[] {
  const compiled: CompiledRule[] = [];
  for (const rule of rules) {
    let parsed = parsedCache.get(rule.rule);
    if (parsed === undefined) {
      try {
        parsed = parseRule(rule.rule);
      } catch {
        // A malformed rule in the table must not break evaluation; it simply never matches.
        parsed = null;
      }
      parsedCache.set(rule.rule, parsed);
    }
    if (parsed) compiled.push({ rule, parsed });
  }
  return compiled;
}

// Deny rules per tool name, per rules array: denyHit runs once per literal and per walked file.
const denyCache = new WeakMap<Rule[], Map<string, Rule[]>>();

/** The first deny rule that matches this call (deny rules only, no content or gap checks), or null. */
export function denyHit(call: CallContext, rules: Rule[]): Rule | null {
  let byTool = denyCache.get(rules);
  if (!byTool) denyCache.set(rules, (byTool = new Map()));
  let denies = byTool.get(call.toolName);
  if (!denies) {
    denies = compile(rules)
      .filter((r) => r.rule.effect === "deny" && toolMatches(r.parsed, call.toolName))
      .map((r) => r.rule);
    byTool.set(call.toolName, denies);
  }
  const verdict = evaluate({ ...call, inspectScripts: false, fsChecks: false }, denies);
  return verdict.decision === "deny" && verdict.reason === "rule" ? verdict.rule : null;
}

export const STRICTNESS: Record<ApprovalMode, number> = { global: 0, ask_developer_once: 1, ask_developer: 2 };

/** The rule that asks for the most; the first one on a tie. */
function strictest(rules: Rule[]): Rule | null {
  const level = (r: Rule) => STRICTNESS[r.approval ?? "global"];
  return rules.reduce<Rule | null>((best, r) => (!best || level(r) > level(best) ? r : best), null);
}

function allowOrAsk(subject: Subject | null, parts: PartResult[]): Verdict {
  const asking = parts.flatMap((p) => p.asking);
  const mode = strictest(asking)?.approval;
  if (!mode) return { decision: "allow", subject, parts };
  return { decision: "ask", rules: [...new Set(asking.filter((r) => r.approval === mode))], mode, subject, parts };
}

/**
 * 1. Any deny rule matching the whole command or any part -> deny.
 * 2. Wildcards, recursive searches and script contents that reach a deny rule -> deny.
 * 3. Every part covered by an allow rule -> allow, or ask when one of the rules needs the developer's approval.
 * 4. Otherwise -> deny as unlisted.
 */
export function evaluate(call: CallContext, rules: Rule[]): Verdict {
  const paths = (call.toolInput as { file_paths?: unknown } | null)?.file_paths;
  if (call.toolName === "MultiEdit" && Array.isArray(paths) && paths.length) {
    const verdicts = paths.map((file_path) => evaluate({ ...call, toolInput: { file_path } }, rules));
    const deleted = (call.toolInput as { deleted_paths?: unknown }).deleted_paths;
    if (Array.isArray(deleted)) {
      verdicts.unshift(
        ...deleted.map((file_path) => {
          const v = evaluate({ ...call, toolName: "DeleteFile", toolInput: { file_path } }, rules);
          return v.decision === "deny" && v.reason === "unlisted" ? { ...v, evaluatedToolName: "DeleteFile" } : v;
        })
      );
    }
    // Inspect every affected path; a deny rule wins over an unlisted path.
    const denied =
      verdicts.find((v) => v.decision === "deny" && v.reason === "rule") ?? verdicts.find((v) => v.decision === "deny");
    return (
      denied ??
      allowOrAsk(
        verdicts[0].subject,
        verdicts.flatMap((v) => v.parts)
      )
    );
  }
  const compiled = compile(rules);
  const denies = compiled.filter((r) => r.rule.effect === "deny");
  const allows = compiled.filter((r) => r.rule.effect === "allow");
  const ctx: MatchContext = { cwd: call.cwd, home: call.home };
  const subject = extractSubject(call.toolName, call.toolInput, call.cwd);

  // What must each be allowed, and what deny rules are checked against.
  let parts: string[];
  let denyCandidates: Array<string | null>;
  // A command made only of shell syntax (e.g. "T=5") runs nothing: no allow rule needed.
  let onlySyntax = false;
  if (subject?.kind === "command") {
    // Heredoc bodies are data: deny rules scanning the whole command must not match text inside them.
    const full = normalizeCommand(stripHeredocBodies(subject.value, subject.shell ?? "bash"));
    parts = splitCommand(subject.value, subject.shell ?? "bash");
    onlySyntax = parts.length === 0;
    denyCandidates = [full, ...parts];
  } else {
    const value = subject ? subject.value : null;
    parts = value === null ? [] : [value];
    denyCandidates = [value];
  }

  const matches = (r: CompiledRule, candidate: string | null) => ruleMatches(r.parsed, call.toolName, subject, candidate, ctx);

  const partResults: PartResult[] = (onlySyntax ? [] : parts.length ? parts : [null]).map((part) => {
    const matched = allows.filter((r) => matches(r, part)).map((r) => r.rule);
    return {
      part: part ?? call.toolName,
      allowedBy: strictest(matched),
      asking: matched.filter((r) => STRICTNESS[r.approval ?? "global"] > 0),
    };
  });

  for (const candidate of denyCandidates) {
    const hit = denies.find((r) => matches(r, candidate));
    if (hit) {
      return { decision: "deny", reason: "rule", rule: hit.rule, matched: candidate, subject, parts: partResults };
    }
  }

  const gap = gapVerdict(call, subject, parts, partResults, rules);
  if (gap) return gap;

  const uncovered = partResults.filter((p) => !p.allowedBy).map((p) => p.part);
  if (uncovered.length === 0) {
    return allowOrAsk(subject, partResults);
  }
  return { decision: "deny", reason: "unlisted", uncovered, subject, parts: partResults };
}

function gapDeny(hit: GapHit, subject: Subject | null, parts: PartResult[]): Verdict {
  return {
    decision: "deny",
    reason: "rule",
    rule: hit.rule,
    matched: hit.value,
    found: { value: hit.value, kind: hit.kind },
    subject,
    parts,
  };
}

/** Checks that look past the command text: wildcards, recursive searches, and script contents. */
function gapVerdict(
  call: CallContext,
  subject: Subject | null,
  parts: string[],
  partResults: PartResult[],
  rules: Rule[]
): Verdict | null {
  if (subject?.kind === "path" && call.toolName === "Grep" && call.fsChecks !== false) {
    const hit = grepToolHit(call.toolInput, call.cwd, call.home, rules);
    if (hit) return gapDeny(hit, subject, partResults);
  }
  if (subject?.kind !== "command") return null;
  // The folder each part runs in: a `cd dir` part moves the later parts. The cd may not last (failed,
  // subshell, variable), so every check also runs in cwd.
  let at = call.cwd;
  for (const part of parts) {
    const [cmd, dir, extra] = splitArgs(part);
    if (cmd === "cd" && !extra && dir !== "-") {
      const target = resolve(at, (dir ?? "~").replace(/^~(?=\/|$)/, call.home));
      if (!/[$`]/.test(dir ?? "") && isDirectory(target)) at = target;
      continue;
    }
    for (const where of new Set([at, call.cwd])) {
      if (call.fsChecks !== false) {
        const gap = wildcardHit(part, call.cwd, call.home, rules, where) ?? searchHit(part, call.cwd, call.home, rules, where);
        if (gap) return gapDeny(gap, subject, partResults);
      }
      const script = call.inspectScripts ? scriptHit(part, call.cwd, call.home, rules, where) : null;
      if (script && "uninspectable" in script) {
        return { decision: "deny", reason: "uninspectable", detail: script.uninspectable, subject, parts: partResults };
      }
      if (script) {
        return {
          decision: "deny",
          reason: "rule",
          rule: script.rule,
          matched: script.value,
          found: { file: script.file, value: script.value, kind: "script" },
          subject,
          parts: partResults,
        };
      }
    }
  }
  return null;
}
