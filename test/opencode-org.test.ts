import "./fixtures/isolate"; // before the gateway modules: never the real opencode config, ~/.codex or ~/.agents
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { opencodeConfigPath, writeOpencodeOrg } from "../src/integrations/opencode/org-content";
import { writeOrgContent } from "../src/integrations/org-content";
import * as opencode from "../src/integrations/opencode/settings";

const server = { name: "linear", url: "https://mcp.linear.app/mcp" };
const USER_CONFIG = { model: "x/y", mcp: { servers: { mine: { type: "local", command: ["mine"] } } } };
const temp = () => join(mkdtempSync(join(tmpdir(), "viewtower-opencode-org-")), "opencode.json");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("opencode.json: ours are set, replaced and removed; the user's own config stays", () => {
  const path = temp();
  writeFileSync(path, JSON.stringify(USER_CONFIG));
  writeOpencodeOrg([server], path);
  assert.deepEqual(read(path).mcp.servers, {
    mine: USER_CONFIG.mcp.servers.mine,
    "viewtower-linear": { type: "remote", url: "https://mcp.linear.app/mcp" },
  });
  writeOpencodeOrg([{ name: "docs", url: "https://docs.example/mcp" }], path);
  assert.deepEqual(Object.keys(read(path).mcp.servers), ["mine", "viewtower-docs"]);
  writeOpencodeOrg([], path);
  assert.deepEqual(read(path), USER_CONFIG);
});

test("opencode.json: none is created without connectors; one with comments is never rewritten", () => {
  const path = temp();
  writeOpencodeOrg([], path);
  assert.equal(existsSync(path), false);
  writeOpencodeOrg([server], path);
  assert.deepEqual(read(path), { mcp: { servers: { "viewtower-linear": { type: "remote", url: server.url } } } });
  writeOpencodeOrg([], path);
  assert.deepEqual(read(path), {});

  const commented = '{\n  // mine\n  "model": "x/y"\n}\n';
  writeFileSync(path, commented);
  assert.throws(() => writeOpencodeOrg([server], path), /not plain JSON/);
  assert.equal(readFileSync(path, "utf8"), commented);
});

test("with only opencode hooks: skills go to ~/.agents/skills, connectors to opencode.json; without hooks both go", () => {
  const skill = { name: "deploy-check", description: "Checks a deploy.", content: "# Deploy" };
  const skillsDir = join(homedir(), ".agents", "skills");
  mkdirSync(skillsDir, { recursive: true });
  opencode.installHooks({ installed: true });
  writeOrgContent([skill], [server], null);
  assert.deepEqual(readdirSync(skillsDir), ["viewtower-deploy-check"]);
  assert.deepEqual(Object.keys(read(opencodeConfigPath()).mcp.servers), ["viewtower-linear"]);

  opencode.uninstallHooks();
  writeOrgContent([skill], [server], null);
  assert.deepEqual(readdirSync(skillsDir), []);
  assert.deepEqual(read(opencodeConfigPath()), {});
});
