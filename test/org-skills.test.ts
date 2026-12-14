import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSkills } from "../src/integrations/shared/skills";

const skill = { name: "deploy-check", description: 'Checks a deploy: "before" release.\nUse it.', content: "# Deploy" };

test("writes prefixed skill folders, removes stale ones and keeps the user's own", () => {
  const dir = mkdtempSync(join(tmpdir(), "viewtower-skills-"));
  mkdirSync(join(dir, "my-own"));
  mkdirSync(join(dir, "viewtower-old"));

  writeSkills(dir, [skill], "viewtower-");

  assert.deepEqual(readdirSync(dir).sort(), ["my-own", "viewtower-deploy-check"]);
  assert.equal(
    readFileSync(join(dir, "viewtower-deploy-check", "SKILL.md"), "utf8"),
    '---\nname: viewtower-deploy-check\ndescription: "Checks a deploy: \\"before\\" release.\\nUse it."\n---\n# Deploy\n'
  );
});

test("an unchanged skill is not rewritten; an edited one is restored", () => {
  const dir = mkdtempSync(join(tmpdir(), "viewtower-skills-"));
  const file = join(dir, "viewtower-deploy-check", "SKILL.md");
  writeSkills(dir, [skill], "viewtower-");
  const written = statSync(file).mtimeMs;

  writeSkills(dir, [skill], "viewtower-");
  assert.equal(statSync(file).mtimeMs, written);

  writeFileSync(file, "edited");
  writeSkills(dir, [skill], "viewtower-");
  assert.match(readFileSync(file, "utf8"), /^---\nname: viewtower-deploy-check/);
});

test("an empty list removes every org skill; a missing folder is not created", () => {
  const dir = mkdtempSync(join(tmpdir(), "viewtower-skills-"));
  writeSkills(dir, [skill], "viewtower-");
  writeSkills(dir, [], "viewtower-");
  assert.deepEqual(readdirSync(dir), []);

  const missing = join(dir, "nope");
  writeSkills(missing, [], "viewtower-");
  assert.throws(() => statSync(missing));
});
