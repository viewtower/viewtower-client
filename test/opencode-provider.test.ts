import "./fixtures/isolate"; // before the gateway modules: never the real opencode config
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeOpencodeProvider } from "../src/integrations/opencode/provider";
import { deleteSettings } from "../src/storage/tables/settings";
import type { OrgProvider } from "../src/services/company/sync";

const P: OrgProvider = {
  base_url: "https://openrouter.ai/api/",
  models: [
    { model: "meta/muse-ember-1.1:free", label: "Muse Ember 1.1" },
    { model: "x/other:free", label: "Other" },
  ],
  default_model: "x/other:free",
  api_key: "sk-or-abcdefgh",
  key_source: "own",
};
const temp = () => join(mkdtempSync(join(tmpdir(), "viewtower-opencode-provider-")), "opencode.json");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

beforeEach(() => deleteSettings("provider:prior:"));

test("provider.viewtower gets all models, model is viewtower/<default>, baseURL ends in /v1", () => {
  const path = temp();
  writeFileSync(path, JSON.stringify({ model: "mine/x", provider: { mine: { npm: "y" } } }));
  writeOpencodeProvider(P, path);
  const c = read(path);
  assert.equal(c.model, "viewtower/x/other:free");
  assert.deepEqual(c.provider.mine, { npm: "y" });
  assert.deepEqual(c.provider.viewtower, {
    npm: "@ai-sdk/openai-compatible",
    name: "viewtower",
    options: { baseURL: "https://openrouter.ai/api/v1", apiKey: "sk-or-abcdefgh" },
    models: { "meta/muse-ember-1.1:free": { name: "Muse Ember 1.1" }, "x/other:free": { name: "Other" } },
  });
});

test("removal restores the previous model and provider entry; empty provider goes", () => {
  const path = temp();
  writeFileSync(path, JSON.stringify({ model: "mine/x" }));
  writeOpencodeProvider(P, path);
  writeOpencodeProvider({ ...P, default_model: "meta/muse-ember-1.1:free" }, path); // keeps the first prior
  writeOpencodeProvider(null, path);
  assert.deepEqual(read(path), { model: "mine/x" });

  const bare = temp();
  writeOpencodeProvider(P, bare);
  writeOpencodeProvider(null, bare);
  assert.deepEqual(read(bare), {});

  const old = temp();
  writeFileSync(old, JSON.stringify({ provider: { viewtower: { name: "mine" } } }));
  writeOpencodeProvider(P, old);
  writeOpencodeProvider(null, old);
  assert.deepEqual(read(old), { provider: { viewtower: { name: "mine" } } });
});

test("no file is created for removal; a file with comments is never touched", () => {
  const path = temp();
  writeOpencodeProvider(null, path);
  assert.equal(existsSync(path), false);
  const commented = '{\n  // mine\n  "model": "x/y"\n}\n';
  writeFileSync(path, commented);
  assert.throws(() => writeOpencodeProvider(P, path), /not plain JSON/);
  assert.equal(readFileSync(path, "utf8"), commented);
});
