import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { OrgSkill } from "../../services/company/sync";

/** Writes only when the text differs, so agents watching the file don't reload on every sync. `mode` is set in any case. */
export function writeFileIfChanged(path: string, text: string, mode?: number): void {
  if (mode !== undefined && existsSync(path)) chmodSync(path, mode);
  if (existsSync(path) && readFileSync(path, "utf8") === text) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

/** SKILL.md of an org skill. A JSON string is a valid YAML scalar, so any description is safe in the frontmatter. */
export function skillFile(name: string, skill: OrgSkill): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(skill.description)}\n---\n${skill.content}\n`;
}

/**
 * Makes `dir` hold exactly the org skills as `<prefix><name>/SKILL.md`. Other `<prefix>*` entries are removed,
 * everything else in `dir` stays: pass "" only for a folder viewtower owns. An edited or deleted SKILL.md is restored.
 */
export function writeSkills(dir: string, skills: OrgSkill[], prefix: string): void {
  const wanted = new Map(skills.map((s) => [prefix + s.name, s]));
  if (existsSync(dir))
    for (const entry of readdirSync(dir))
      if (entry.startsWith(prefix) && !wanted.has(entry)) rmSync(join(dir, entry), { recursive: true, force: true });
  for (const [name, skill] of wanted) writeFileIfChanged(join(dir, name, "SKILL.md"), skillFile(name, skill));
}
