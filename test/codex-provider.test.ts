import "./fixtures/isolate"; // before the gateway modules: never the real ~/.codex
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCodexProvider } from "../src/integrations/codex/provider";
import { writeCodexOrg } from "../src/integrations/codex/org-content";
import { deleteSettings } from "../src/storage/tables/settings";
import type { OrgProvider } from "../src/services/company/sync";

const P: OrgProvider = {
  base_url: "https://openrouter.ai/api/",
  models: [
    { model: "meta/muse-ember-1.1:free", label: "Muse Ember 1.1" },
    { model: "x/other:free", label: "Other" },
  ],
  default_model: "meta/muse-ember-1.1:free",
  api_key: "sk-or-abcdefgh",
  key_source: "global",
};
const template = JSON.parse(readFileSync(join(__dirname, "..", "assets", "codex-model-template.json"), "utf8"));

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "viewtower-codex-provider-"));
  let stops = 0;
  const opts = {
    configPath: join(dir, "config.toml"),
    catalogPath: join(dir, "catalog.json"),
    run: () => void stops++,
  };
  return {
    opts,
    stops: () => stops,
    config: () => readFileSync(opts.configPath, "utf8"),
    catalog: () => JSON.parse(readFileSync(opts.catalogPath, "utf8")),
  };
}

beforeEach(() => deleteSettings("provider:prior:"));

test("writes the top block, the provider block and a catalog cloned from the template", () => {
  const t = setup();
  writeCodexProvider(P, t.opts);
  const toml = t.config();
  assert.ok(toml.startsWith("# >>> viewtower: company provider (managed, do not edit) >>>\n"));
  assert.match(toml, /model_provider = "viewtower"\nmodel = "meta\/muse-ember-1\.1:free"\nmodel_catalog_json = /);
  assert.ok(toml.includes(JSON.stringify(t.opts.catalogPath)));
  assert.match(
    toml,
    /\[model_providers\.viewtower\]\nname = "viewtower"\nbase_url = "https:\/\/openrouter\.ai\/api\/v1"\nwire_api = "responses"\nexperimental_bearer_token = "sk-or-abcdefgh"\n/
  );
  const { models } = t.catalog();
  assert.equal(models.length, 2);
  assert.deepEqual(models[1], {
    ...template,
    slug: "x/other:free",
    display_name: "Other",
    description: "Other via openrouter.ai",
    priority: 1,
  });
  assert.equal(models[0].slug, "meta/muse-ember-1.1:free");
  assert.equal(models[0].priority, 0);
});

test("coexists with the connector block, both ways", () => {
  const t = setup();
  const servers = [{ name: "linear", url: "https://mcp.linear.app/mcp" }];
  const skillsDir = join(mkdtempSync(join(tmpdir(), "viewtower-skills-")), "skills");
  writeCodexOrg([], servers, { skillsDir, configPath: t.opts.configPath });
  writeCodexProvider(P, t.opts);
  assert.match(t.config(), /\[mcp_servers\.viewtower-linear\]/);
  assert.match(t.config(), /\[model_providers\.viewtower\]/);
  writeCodexOrg([], [], { skillsDir, configPath: t.opts.configPath });
  assert.doesNotMatch(t.config(), /mcp_servers/);
  assert.match(t.config(), /\[model_providers\.viewtower\]/);
  writeCodexOrg([], servers, { skillsDir, configPath: t.opts.configPath });
  writeCodexProvider(null, t.opts);
  assert.match(t.config(), /\[mcp_servers\.viewtower-linear\]/);
  assert.doesNotMatch(t.config(), /model_provider|viewtower: company provider/);
});

test("the user's own top-level model lines are removed and restored; their tables stay", () => {
  const t = setup();
  const user = 'model = "gpt-5"\nmodel_provider = "mine"\n\n[tui]\ntheme = "x"\n';
  writeFileSync(t.opts.configPath, user);
  writeCodexProvider(P, t.opts);
  const toml = t.config();
  assert.doesNotMatch(toml, /gpt-5|"mine"/);
  assert.match(toml, /\[tui\]\ntheme = "x"/);
  writeCodexProvider({ ...P, api_key: "sk-new-12345678" }, t.opts); // re-apply keeps the prior
  writeCodexProvider(null, t.opts);
  const back = t.config();
  assert.match(back, /^model = "gpt-5"\nmodel_provider = "mine"\n/);
  assert.match(back, /\[tui\]\ntheme = "x"/);
  assert.doesNotMatch(back, /viewtower/);
  assert.equal(existsSync(t.opts.catalogPath), false);
});

test("model lines inside the user's tables are not touched", () => {
  const t = setup();
  writeFileSync(t.opts.configPath, '[profiles.a]\nmodel = "keep"\n');
  writeCodexProvider(P, t.opts);
  assert.match(t.config(), /\[profiles\.a\]\nmodel = "keep"/);
  writeCodexProvider(null, t.opts);
  assert.equal(t.config(), '[profiles.a]\nmodel = "keep"\n');
});

test("codex remote-control stop runs only when the catalog changes; a failing runner is ignored", () => {
  const t = setup();
  writeCodexProvider(P, t.opts);
  assert.equal(t.stops(), 1);
  writeCodexProvider(P, t.opts);
  assert.equal(t.stops(), 1);
  writeCodexProvider({ ...P, api_key: "sk-new-12345678" }, t.opts); // key only: catalog same
  assert.equal(t.stops(), 1);
  writeCodexProvider({ ...P, models: [P.models[0]] }, t.opts);
  assert.equal(t.stops(), 2);
  writeCodexProvider(null, t.opts);
  assert.equal(t.stops(), 3);
  writeCodexProvider(null, t.opts); // nothing left: no stop, no file
  assert.equal(t.stops(), 3);
  assert.equal(t.config(), "");

  const bad = setup();
  bad.opts.run = () => {
    throw Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
  };
  assert.doesNotThrow(() => writeCodexProvider(P, bad.opts));
});

test("provider and connector writers do not move each other's blocks (no churn)", () => {
  const t = setup();
  const dir = join(t.opts.configPath, "..");
  const servers = [{ name: "docs", url: "https://docs.example.com/mcp" }];
  const org = () => writeCodexOrg([], servers as never, { skillsDir: join(dir, "skills"), configPath: t.opts.configPath });
  writeFileSync(t.opts.configPath, 'approval = "never"\n\n[projects."/x"]\ntrust = "trusted"\n');
  writeCodexProvider(P, t.opts);
  org();
  const settled = t.config();
  assert.ok(settled.indexOf("[model_providers.viewtower]") < settled.indexOf("[mcp_servers."));
  assert.ok(settled.indexOf("# >>> viewtower: company connectors") < settled.indexOf("[mcp_servers."));
  org();
  writeCodexProvider(P, t.opts);
  assert.equal(t.config(), settled);
  org();
  assert.equal(t.config(), settled);
});

test("no provider and nothing saved leaves the developer's file byte for byte", () => {
  const t = setup();
  const raw = 'model = "gpt-5"\n\n\n[projects."/x"]\ntrust = "trusted"\n\n\n';
  writeFileSync(t.opts.configPath, raw);
  writeCodexProvider(null, t.opts);
  assert.equal(t.config(), raw);
});

test("model lines added while the provider is active are restored too", () => {
  const t = setup();
  writeCodexProvider(P, t.opts);
  const text = `${t.config()}`.replace(/(# <<< viewtower provider <<<\n)/, '$1model = "o3"\n');
  writeFileSync(t.opts.configPath, text);
  writeCodexProvider(P, t.opts);
  writeCodexProvider(null, t.opts);
  assert.match(t.config(), /^model = "o3"\n/);
  assert.equal((t.config().match(/^model = /gm) ?? []).length, 1);
});

const count = (text: string, re: RegExp) => (text.match(re) ?? []).length;

test("a model line added after the last sync wins on removal, without a duplicate key", () => {
  const t = setup();
  writeFileSync(t.opts.configPath, 'model = "gpt-5"\nmodel_provider = "mine"\n');
  writeCodexProvider(P, t.opts);
  writeFileSync(t.opts.configPath, t.config().replace(/(# <<< viewtower provider <<<\n)/, '$1model = "o3"\n'));
  writeCodexProvider(null, t.opts);
  assert.equal(count(t.config(), /^model = /gm), 1);
  assert.match(t.config(), /^model = "o3"$/m);
  assert.match(t.config(), /^model_provider = "mine"$/m);
});

test("a provider that cannot be applied changes nothing, and removal after it adds no duplicate", () => {
  const t = setup();
  writeFileSync(t.opts.configPath, 'model = "gpt-5"\n');
  assert.throws(() => writeCodexProvider({ ...P, base_url: "https://" }, t.opts));
  assert.equal(t.config(), 'model = "gpt-5"\n');
  writeCodexProvider(null, t.opts);
  assert.equal(t.config(), 'model = "gpt-5"\n');
});

test("settings and tables Codex saves inside our blocks survive the next sync and the removal", () => {
  const t = setup();
  writeCodexProvider(P, t.opts);
  // Where Codex puts them: before the comment that ends each block.
  writeFileSync(
    t.opts.configPath,
    t
      .config()
      .replace("# <<< viewtower provider <<<", 'model_reasoning_effort = "high"\n# <<< viewtower provider <<<')
      .replace(
        "# <<< viewtower provider endpoint <<<",
        '\n[projects."/x"]\ntrust_level = "trusted"\n# <<< viewtower provider endpoint <<<'
      )
  );
  writeCodexProvider({ ...P, api_key: "sk-new-12345678" }, t.opts);
  const toml = t.config();
  assert.equal(count(toml, /^model_reasoning_effort = "high"$/gm), 1);
  assert.equal(count(toml, /^\[projects\."\/x"\]\ntrust_level = "trusted"$/gm), 1);
  assert.equal(count(toml, /^\[model_providers\.viewtower\]$/gm), 1);
  assert.ok(toml.indexOf("model_reasoning_effort") < toml.indexOf("[model_providers.viewtower]"));
  writeCodexProvider({ ...P, api_key: "sk-new-12345678" }, t.opts);
  assert.equal(t.config(), toml);
  writeCodexProvider(null, t.opts);
  assert.equal(t.config(), 'model_reasoning_effort = "high"\n\n[projects."/x"]\ntrust_level = "trusted"\n');
});

test("lines of multi-line arrays and strings are not taken for table headers or model lines", () => {
  const t = setup();
  const user =
    'notify = [\n  ["x"], # ]\n  ["y"]\n]\nnote = """\n[no]\nmodel = "text"\n"""\nmodel = "gpt-5"\n\n[tui]\ntheme = "x"\n';
  writeFileSync(t.opts.configPath, user);
  writeCodexProvider(P, t.opts);
  const toml = t.config();
  assert.ok(toml.includes('notify = [\n  ["x"], # ]\n  ["y"]\n]\nnote = """\n[no]\nmodel = "text"\n"""\n'));
  assert.doesNotMatch(toml, /gpt-5/);
  assert.ok(toml.indexOf('"""\n\n') < toml.indexOf("[model_providers.viewtower]"));
  writeCodexProvider(null, t.opts);
  assert.equal(count(t.config(), /^model = "gpt-5"$/gm), 1);
  assert.ok(t.config().includes('note = """\n[no]\nmodel = "text"\n"""\n'));
});

test("a quoted model key is taken out and restored like a bare one", () => {
  const t = setup();
  writeFileSync(t.opts.configPath, '"model" = "gpt-5"\n');
  writeCodexProvider(P, t.opts);
  assert.doesNotMatch(t.config(), /gpt-5/);
  writeCodexProvider(null, t.opts);
  assert.equal(t.config(), '"model" = "gpt-5"\n');
});

test("the config file holding the key is readable by its owner only", { skip: process.platform === "win32" }, () => {
  const t = setup();
  writeFileSync(t.opts.configPath, 'model = "gpt-5"\n', { mode: 0o644 });
  writeCodexProvider(P, t.opts);
  assert.equal(statSync(t.opts.configPath).mode & 0o777, 0o600);
});
