import type { ApprovalMode } from "../../entities/tool-call";
import { integrationFor } from "../../integrations";
import * as groupTable from "../../storage/tables/rule-groups";
import * as ruleTable from "../../storage/tables/tool-rules";
import { parseRule } from "../tool-security/matching/pattern";
import { request } from "./api";
import { syncNow } from "./sync";

// Admin writes to the organization: the company server takes each change, then a sync applies it here.
// A sync that fails after a successful write is reported as synced: false, not thrown.

const PREFIX = "company-";

interface RemoteRule {
  id: string;
  skill: string;
  command: string | null;
  comment: string | null;
  techstack_labels: string[];
  allowed: boolean;
  // Missing on older servers.
  approval_mode?: string;
}

interface RemoteGroup {
  id: string;
  title: string;
  subtitle: string | null;
  rules: RemoteRule[];
}

// Every sync renumbers the local ids, so the page sends what it expects each id to be (group key, rule and
// effect). A mismatch means the page is stale: the id may now name another rule or group.
const stale = () => Object.assign(new Error("Rules changed since the page loaded. Reload and retry."), { status: 409 });

/** The company group uuid behind a group key. Groups the company doesn't own can't be written. */
function uuidOfKey(key: string | undefined): string {
  if (!key?.startsWith(PREFIX)) throw new Error("Not a company rule group.");
  return key.slice(PREFIX.length);
}

function uuidOf(localGroupId: number, expectedKey: unknown): string {
  const key = groupTable.getGroup(localGroupId)?.key;
  const uuid = uuidOfKey(key);
  if (key !== expectedKey) throw stale();
  return uuid;
}

/** The group a new rule goes to: the one given, else the first company group. */
function targetUuid(localGroupId: number | null, expectedKey: unknown): string {
  if (localGroupId !== null) return uuidOf(localGroupId, expectedKey);
  const first = groupTable.listGroups().find((g) => g.key.startsWith(PREFIX));
  if (!first) throw new Error("Create a rule group in the portal first.");
  return uuidOfKey(first.key);
}

const hooksInstalled = () => ["claude", "codex", "opencode"].some((id) => integrationFor(id).hooksInstalled());

async function synced(): Promise<boolean> {
  return syncNow(hooksInstalled()).then(
    () => true,
    () => false
  );
}

export async function addOrgRules(
  rules: string[],
  effect: "allow" | "deny",
  localGroupId: number | null,
  groupKey: unknown,
  note: string | null,
  techStacks: string[] | null = null,
  approval: ApprovalMode = "global"
): Promise<{ rules: string[]; synced: boolean }> {
  const group = targetUuid(localGroupId, groupKey);
  // "general" means all stacks; the portal never stores it as a label.
  const labels = (techStacks ?? []).filter((s) => s !== "general");
  let added = 0;
  try {
    for (const rule of rules) {
      const { tool, pattern } = parseRule(rule);
      await request(
        "POST",
        `/rule-groups/${group}/rules`,
        {
          skill: tool,
          command: pattern,
          comment: note,
          techstack_labels: labels,
          allowed: effect === "allow",
          ...(approval !== "global" ? { approval_mode: approval } : {}),
        },
        true
      );
      added++;
    }
  } catch (err) {
    // The rules already added are in the org: bring them here so a retry only adds the rest.
    if (added) await synced();
    throw err;
  }
  return { rules, synced: await synced() };
}

export interface ExpectedRule {
  rule?: unknown;
  effect?: unknown;
}

/** The org rule behind a local rule: same skill, command and allow/deny in its company group. */
async function remoteRule(localRuleId: number, expected: ExpectedRule): Promise<RemoteRule> {
  const local = ruleTable.getRule(localRuleId);
  if (!local) throw new Error(`Rule #${localRuleId} does not exist.`);
  if (local.rule !== expected.rule || local.effect !== expected.effect) throw stale();
  const group = uuidOfKey(local.group_id === null ? undefined : groupTable.getGroup(local.group_id)?.key);
  const { tool, pattern } = parseRule(local.rule);
  const groups = await request<RemoteGroup[]>("GET", "/rule-groups", undefined, true);
  const rule = groups
    .find((g) => g.id === group)
    ?.rules.find((r) => r.skill === tool && (r.command || null) === pattern && r.allowed === (local.effect === "allow"));
  if (!rule) {
    await synced();
    throw new Error("Rule already changed in portal, sync and retry");
  }
  return rule;
}

export async function removeOrgRule(localRuleId: number, expected: ExpectedRule): Promise<{ synced: boolean }> {
  const rule = await remoteRule(localRuleId, expected);
  await request("DELETE", `/rules/${rule.id}`, undefined, true);
  return { synced: await synced() };
}

/** Moves an org rule to another company group and/or changes its approval mode. */
export async function updateOrgRule(
  localRuleId: number,
  expected: ExpectedRule,
  patch: { groupId?: number; groupKey?: unknown; approval?: ApprovalMode }
): Promise<{ synced: boolean }> {
  const target = patch.groupId === undefined ? undefined : uuidOf(patch.groupId, patch.groupKey);
  const rule = await remoteRule(localRuleId, expected);
  await request(
    "PUT",
    `/rules/${rule.id}`,
    {
      skill: rule.skill,
      command: rule.command,
      comment: rule.comment,
      techstack_labels: rule.techstack_labels,
      allowed: rule.allowed,
      approval_mode: patch.approval ?? rule.approval_mode,
      group_id: target,
    },
    true
  );
  return { synced: await synced() };
}

/** Replies with the new group's local id (null until synced), so the page can open it. */
export async function createOrgGroup(title: string, description: string | null): Promise<{ id: number | null; synced: boolean }> {
  const created = await request<{ id: string }>("POST", "/rule-groups", { title, subtitle: description }, true);
  const ok = await synced();
  return { id: groupTable.getGroupByKey(`${PREFIX}${created.id}`.toLowerCase())?.id ?? null, synced: ok };
}

export async function updateOrgGroup(
  localGroupId: number,
  key: unknown,
  patch: { title?: string; description?: string | null }
): Promise<{ synced: boolean }> {
  const uuid = uuidOf(localGroupId, key);
  const local = groupTable.getGroup(localGroupId);
  await request(
    "PUT",
    `/rule-groups/${uuid}`,
    {
      title: patch.title ?? local?.title,
      subtitle: patch.description === undefined ? (local?.description ?? null) : patch.description,
    },
    true
  );
  return { synced: await synced() };
}

export async function removeOrgGroup(localGroupId: number, key: unknown): Promise<{ synced: boolean }> {
  await request("DELETE", `/rule-groups/${uuidOf(localGroupId, key)}`, undefined, true);
  return { synced: await synced() };
}
