import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { packageFile } from "../../helpers/paths";
import { GATEWAY_DIR } from "../../storage/database";
import type { OrgProvider } from "../../services/company/sync";
import { dropPrior, peekPrior, savePrior, updatePrior } from "../shared/provider-prior";
import { writeFileIfChanged } from "../shared/skills";
import { codexConfigPath } from "./org-content";

// The company's AI provider for Codex: a marked block at the top of config.toml (model, provider, catalog), a
// marked [model_providers.viewtower] block at the end, and a generated model catalog in the gateway folder.
// The developer's own top-level model lines are taken out (raw) and put back when the provider goes. The connector
// block of org-content.ts is a different block: each function cuts out only its own.

const TOP_BEGIN = "# >>> viewtower: company provider (managed, do not edit) >>>";
const TOP_END = "# <<< viewtower provider <<<";
const TABLE_BEGIN = "# >>> viewtower: company provider endpoint (managed, do not edit) >>>";
const TABLE_END = "# <<< viewtower provider endpoint <<<";
const BLOCKS = [
  /\n*# >>> viewtower: company provider \(managed, do not edit\) >>>\n[\s\S]*?# <<< viewtower provider <<<\n?/,
  /\n*# >>> viewtower: company provider endpoint \(managed, do not edit\) >>>\n[\s\S]*?# <<< viewtower provider endpoint <<<\n?/,
];
const TOP_KEY = /^\s*(["']?)(model|model_provider|model_catalog_json)\1\s*=/;
const keyOf = (line: string) => TOP_KEY.exec(line)![2];
const OUR_TABLE = /^\s*\[model_providers\.viewtower[\].]/;

/** Codex saves its own settings inside our blocks, before the end comment: those lines are not ours and stay. */
function cutBlocks(text: string): string {
  const inside = (block: string) => block.trim().split("\n").slice(1, -1);
  return text
    .replace(BLOCKS[0], (block) => {
      const kept = inside(block).filter((l) => l.trim() && !TOP_KEY.test(l));
      return kept.length ? `\n${kept.join("\n")}\n` : "\n";
    })
    .replace(BLOCKS[1], (block) => {
      let ours = true;
      const kept = inside(block).filter((l) => {
        if (/^\s*\[/.test(l)) ours = OUR_TABLE.test(l);
        return !ours;
      });
      return kept.length ? `\n\n${kept.join("\n").trimEnd()}\n\n` : "\n";
    });
}

const STRING_OR_COMMENT = /"""(?:\\[\s\S]|[^\\])*?"""+|'''[\s\S]*?'''+|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*/g;

/** Which lines start a statement, not continue a multi-line array or string. */
function statementStarts(text: string): boolean[] {
  let depth = 0;
  return text
    .replace(STRING_OR_COMMENT, (m) => m.replace(/[^\n]/g, "").replace(/\n/g, "\n\0"))
    .split("\n")
    .map((line) => {
      const starts = depth === 0 && !line.startsWith("\0");
      for (const c of line) depth += "[{".includes(c) ? 1 : "]}".includes(c) ? -1 : 0;
      return starts;
    });
}

export const codexCatalogPath = () => join(GATEWAY_DIR, "codex-model-catalog.json");

function stopRemoteControl(): void {
  spawnSync("codex", ["remote-control", "stop"], { timeout: 5000, stdio: "ignore" });
}
let runner: () => void = stopRemoteControl;
/** Tests swap the `codex remote-control stop` call, so none touches a real Codex. */
export const setCodexStopRunner = (fn: () => void) => void (runner = fn);

interface Options {
  configPath?: string;
  catalogPath?: string;
  run?: () => void;
}

function catalogFor(provider: OrgProvider): string {
  const template = JSON.parse(readFileSync(packageFile("assets", "codex-model-template.json"), "utf8"));
  const host = new URL(provider.base_url).host;
  const models = provider.models.map((m, i) => ({
    ...template,
    slug: m.model,
    display_name: m.label,
    description: `${m.label} via ${host}`,
    priority: i,
  }));
  return JSON.stringify({ models }, null, 2) + "\n";
}

/** Applies the provider, or with null removes ours and restores the developer's lines. Writes only on change. */
export function writeCodexProvider(
  provider: OrgProvider | null,
  { configPath = codexConfigPath(), catalogPath = codexCatalogPath(), run = runner }: Options = {}
): void {
  const text = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const hadBlocks = BLOCKS.some((b) => b.test(text));
  let rest = cutBlocks(text).replace(/^\n+/, "").replace(/\n+$/, "\n");
  if (!rest.trim()) rest = "";

  // The developer's own top-level lines: before the first [table] header only.
  const lines = rest.split("\n");
  const starts = statementStarts(rest);
  const isTopKey = (l: string, i: number) => starts[i] && TOP_KEY.test(l);
  // The connector block starts with a comment: our table goes before it, never inside it.
  const header = lines.findIndex((l, i) => starts[i] && /^\s*(\[|# >>> viewtower)/.test(l));
  const topEnd = header === -1 ? lines.length : header;
  const own = lines.slice(0, topEnd).filter(isTopKey);
  const missing = (saved: string[]) => saved.filter((l) => !own.some((o) => keyOf(o) === keyOf(l)));

  let next: string;
  let catalog: string | null = null;
  if (provider) {
    catalog = catalogFor(provider); // first: a failure here must leave nothing saved
    const prior = peekPrior("codex");
    if (!prior) savePrior("codex", { lines: own });
    else if (own.length) {
      // Lines the developer added while the provider was active: newest per key wins, so a restore has no duplicates.
      const saved = (Array.isArray(prior.lines) ? prior.lines : []) as string[];
      updatePrior("codex", { lines: missing(saved).concat(own) });
    }
    const head = lines
      .slice(0, topEnd)
      .filter((l, i) => !isTopKey(l, i))
      .join("\n")
      .replace(/\n+$/, "");
    const tail = lines.slice(topEnd).join("\n").replace(/\n+$/, "\n");
    const top = `${TOP_BEGIN}\nmodel_provider = "viewtower"\nmodel = ${JSON.stringify(provider.default_model)}\nmodel_catalog_json = ${JSON.stringify(catalogPath)}\n${TOP_END}\n`;
    const table = `${TABLE_BEGIN}\n[model_providers.viewtower]\nname = "viewtower"\nbase_url = ${JSON.stringify(`${provider.base_url.replace(/\/+$/, "")}/v1`)}\nwire_api = "responses"\nexperimental_bearer_token = ${JSON.stringify(provider.api_key)}\n${TABLE_END}\n`;
    next = `${top}${head.trim() ? `\n${head}\n` : ""}\n${table}${tail.trim() ? `\n${tail}` : ""}`;
  } else {
    const prior = peekPrior("codex");
    const restored = prior && Array.isArray(prior.lines) ? missing(prior.lines as string[]) : [];
    next = restored.length ? `${restored.join("\n")}\n${rest ? `\n${rest}` : ""}` : hadBlocks ? rest : text;
  }
  if (next !== text && (existsSync(configPath) || next)) writeFileIfChanged(configPath, next, provider ? 0o600 : undefined);
  if (!provider) dropPrior("codex");

  const had = existsSync(catalogPath) ? readFileSync(catalogPath, "utf8") : null;
  if (catalog !== null) writeFileIfChanged(catalogPath, catalog);
  else if (had !== null) rmSync(catalogPath, { force: true });
  if (had !== catalog) {
    try {
      run();
    } catch {
      // Codex missing or slow: the catalog is picked up at its next start.
    }
  }
}
