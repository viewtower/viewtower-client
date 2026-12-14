import "./fixtures/isolate"; // before the gateway modules: never the real ~/.codex or ~/.agents
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCodexOrg } from "../src/integrations/codex/org-content";

const skill = { name: "deploy-check", description: "Checks a deploy.", content: "# Deploy" };
const server = { name: "linear", url: "https://mcp.linear.app/mcp" };
const USER_CONFIG = 'model = "gpt"\n\n[mcp_servers.mine]\nurl = "https://example.com/mcp"\n';

function temp() {
  const root = mkdtempSync(join(tmpdir(), "viewtower-codex-org-"));
  const skillsDir = join(root, "skills");
  const configPath = join(root, "config.toml");
  mkdirSync(join(skillsDir, "my-own"), { recursive: true });
  writeFileSync(configPath, USER_CONFIG);
  return { skillsDir, configPath };
}

test("writes prefixed skills and a marked connector block; the user's own stay untouched", () => {
  const paths = temp();
  writeCodexOrg([skill], [server], paths);
  assert.deepEqual(readdirSync(paths.skillsDir).sort(), ["my-own", "viewtower-deploy-check"]);
  assert.match(
    readFileSync(join(paths.skillsDir, "viewtower-deploy-check", "SKILL.md"), "utf8"),
    /^---\nname: viewtower-deploy-check\n/
  );
  assert.equal(
    readFileSync(paths.configPath, "utf8"),
    USER_CONFIG +
      "\n# >>> viewtower: company connectors (managed, do not edit) >>>\n" +
      '[mcp_servers.viewtower-linear]\nurl = "https://mcp.linear.app/mcp"\n' +
      "# <<< viewtower <<<\n"
  );
});

test("a new sync replaces the block; empty lists remove ours and leave config.toml byte for byte", () => {
  const paths = temp();
  writeCodexOrg([skill], [server], paths);
  writeCodexOrg([], [{ name: "docs", url: "https://docs.example/mcp" }], paths);
  const config = readFileSync(paths.configPath, "utf8");
  assert.doesNotMatch(config, /viewtower-linear/);
  assert.match(config, /\[mcp_servers\.viewtower-docs\]/);
  assert.equal(existsSync(join(paths.skillsDir, "viewtower-deploy-check")), false);

  writeCodexOrg([], [], paths);
  assert.equal(readFileSync(paths.configPath, "utf8"), USER_CONFIG);
  assert.deepEqual(readdirSync(paths.skillsDir), ["my-own"]);
});

test("no config.toml and no connectors: none is created", () => {
  const root = mkdtempSync(join(tmpdir(), "viewtower-codex-org-"));
  const configPath = join(root, "config.toml");
  writeCodexOrg([skill], [], { skillsDir: join(root, "skills"), configPath });
  assert.equal(existsSync(configPath), false);
});
