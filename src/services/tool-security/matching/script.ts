import { readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { denyHit, type Rule } from "./engine";
import { expandBraces, expandWildcards } from "./paths";
import { normalizePath } from "./pattern";

// Script inspection: the content of a script a command runs, and its local imports, is checked against
// the deny rules. The literals in it are checked as a path and as a shell command.
// ponytail: literal scan only; concatenation (".e"+"nv") and computed paths slip through. OS sandbox (denyRead) is the real fix.

const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 50;
const INTERPRETER = /^(python[0-9.]*|node|tsx|ts-node|bash|sh|zsh|ruby|perl|php|bun|deno)$/;
const JS_EXTS = [".js", ".ts", ".mjs", ".cjs", ".tsx", ".jsx", ".mts", ".cts"];
const PY_IMPORT = /^[ \t]*import[ \t]+([ \t\w.,]+)/gm;
const PY_FROM = /^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+([^\n]+)/gm;
const JS_IMPORT = /\b(?:from|import|require)\s*\(?\s*['"]([^'"\n]+)['"]/g;
const SH_SOURCE = /^[ \t]*(?:source|\.)[ \t]+(\S+)/gm;
const LITERAL = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\\n]|\\.)*)`/g;
// Interpreter options whose value is the next argument (not the script). Preloads are scripts too.
const PRELOAD = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"]);
const NODE_VALUE_OPTS = new Set([...PRELOAD, "-C", "--conditions"]);
const PY_VALUE_OPTS = new Set(["-W", "-X", "-Q"]);

export interface ScriptFile {
  path: string;
  content: string;
  shell: boolean;
}

/** Shell-like split of a command part: whitespace-separated, quotes kept. */
export function rawArgs(part: string): string[] {
  return part.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
}

export function unquote(token: string): string {
  return token.replace(/"([^"]*)"|'([^']*)'/g, (_, double?: string, single?: string) => double ?? single ?? "");
}

/** Shell-like split of a command part: whitespace-separated, quotes removed. */
export function splitArgs(part: string): string[] {
  return rawArgs(part).map(unquote);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The absolute path of a file inside the project folder, or null. */
function localFile(path: string, cwd: string): string | null {
  const abs = resolve(cwd, path);
  const rel = relative(cwd, abs);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return null;
  return isFile(abs) ? abs : null;
}

/** The parent packages' __init__.py files of a dotted module (Python runs them first). */
function parentInits(mod: string): string[] {
  const names = mod.split(".");
  return names.slice(1).map((_, i) => [...names.slice(0, i + 1), "__init__.py"].join("/"));
}

function pythonModule(base: string, mod: string, cwd: string): string[] {
  const stem = join(base, ...mod.split("."));
  const leaf = mod
    ? (localFile(`${stem}.py`, cwd) ?? localFile(join(stem, "__init__.py"), cwd))
    : localFile(join(base, "__init__.py"), cwd);
  const parents = mod ? parentInits(mod).map((p) => localFile(join(base, p), cwd)) : [];
  return [...parents, leaf].filter((f): f is string => f !== null);
}

/** Absolute paths of the scripts this command part runs: interpreter + file, or a direct path. `at` is where it runs. */
export function scriptsRun(part: string, cwd: string, at = cwd, home = ""): string[] {
  const [first, ...tail] = splitArgs(part);
  if (!first) return [];
  const name = basename(first);
  // The shell expands braces, wildcards and backslash escapes before the interpreter sees the path; every match is inspected.
  const local = (paths: string[]) =>
    paths
      .flatMap((p) => expandBraces(p.replace(/\\(.)/g, "$1")))
      .flatMap((p) => (/[*?[]/.test(p) ? expandWildcards(p, at, home) : [p]))
      .map((p) => localFile(resolve(at, p), cwd))
      .filter((f): f is string => f !== null);
  let rest: string[];
  if (name === "npx" && tail[0] === "tsx") rest = tail.slice(1);
  else if ((name === "bun" || name === "deno") && tail[0] === "run") rest = tail.slice(1);
  else if (INTERPRETER.test(name)) rest = tail;
  else return first.includes("/") ? local([first]) : [];
  const python = /^python[0-9.]*$/.test(name);
  const valueOpts = python ? PY_VALUE_OPTS : /^(node|tsx|npx|ts-node|bun)$/.test(name) ? NODE_VALUE_OPTS : new Set<string>();
  const scripts: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const [flag, value] = rest[i].split(/=(.*)/s);
    if (PRELOAD.has(flag) && valueOpts.has(flag)) scripts.push(value ?? rest[i + 1] ?? "");
    // -m mod, -mmod, or a cluster of no-value flags ending in m (-Bm mod).
    const m = python ? /^-[bBdEhiIOPqRsSuvVx]*m(.*)$/s.exec(rest[i]) : null;
    if (m) {
      const mod = m[1] || rest[i + 1];
      if (!mod) break;
      // "/" not join(): local() treats a backslash as a shell escape, so Windows separators would be dropped.
      const stem = mod.split(".").join("/");
      scripts.push(...parentInits(mod), `${stem}.py`, `${stem}/__main__.py`, `${stem}/__init__.py`);
      break;
    }
    if (valueOpts.has(rest[i])) i++;
    else if (!rest[i].startsWith("-")) {
      scripts.push(rest[i]);
      break;
    }
  }
  return local(scripts.filter(Boolean));
}

function language(path: string, content: string): "python" | "js" | "shell" | null {
  const ext = extname(path).toLowerCase();
  if (ext === ".py") return "python";
  if (JS_EXTS.includes(ext)) return "js";
  if ([".sh", ".bash", ".zsh"].includes(ext)) return "shell";
  const shebang = /^#!.*\b(python|node|bash|sh|zsh)/.exec(content);
  if (!shebang) return null;
  return shebang[1] === "python" ? "python" : shebang[1] === "node" ? "js" : "shell";
}

function pythonImports(content: string, dir: string, cwd: string, at: string): string[] {
  const out: string[] = [];
  const firstIn = (bases: string[], mods: string[]) => {
    for (const base of bases) {
      const hits = mods.flatMap((mod) => pythonModule(base, mod, cwd));
      if (hits.length) return hits;
    }
    return [];
  };
  for (const m of content.matchAll(PY_IMPORT)) {
    for (const name of m[1].split(",")) {
      const mod = name.trim().split(/\s+/)[0];
      if (mod) out.push(...firstIn([dir, at], [mod]));
    }
  }
  for (const m of content.matchAll(PY_FROM)) {
    const dots = m[1].length;
    let base = dir;
    for (let i = 1; i < dots; i++) base = dirname(base);
    const names = m[3]
      .replace(/[()]/g, "")
      .split(",")
      .map((n) => n.trim().split(/\s+/)[0])
      .filter(Boolean);
    const mods = [m[2], ...names.map((n) => (m[2] ? `${m[2]}.${n}` : n))];
    out.push(...firstIn(dots ? [base] : [dir, at], mods));
  }
  return out;
}

function jsImports(content: string, dir: string, cwd: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(JS_IMPORT)) {
    const spec = m[1];
    if (!spec.startsWith(".")) continue;
    const target = resolve(dir, spec);
    const candidates = [target, ...JS_EXTS.map((e) => target + e), ...JS_EXTS.map((e) => join(target, "index" + e))];
    for (const candidate of candidates) {
      const file = localFile(candidate, cwd);
      if (file) {
        out.push(file);
        break;
      }
    }
  }
  return out;
}

function shellImports(content: string, cwd: string, at: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(SH_SOURCE)) {
    const file = localFile(resolve(at, m[1].replace(/['"]/g, "")), cwd);
    if (file) out.push(file);
  }
  return out;
}

/** Files to inspect, starting from the entries and following local imports; uninspectable when too big, binary or too many. */
export function inspectScripts(entries: string[], cwd: string, at = cwd): { files: ScriptFile[] } | { uninspectable: string } {
  const files: ScriptFile[] = [];
  const queue = [...entries];
  const seen = new Set<string>();
  while (queue.length) {
    const path = queue.shift() as string;
    if (seen.has(path)) continue;
    seen.add(path);
    if (seen.size > MAX_FILES) return { uninspectable: `more than ${MAX_FILES} files` };
    let bytes: Buffer;
    try {
      if (statSync(path).size > MAX_BYTES) return { uninspectable: "larger than 1 MB" };
      bytes = readFileSync(path);
    } catch {
      return { uninspectable: `${relative(cwd, path)} is not readable` };
    }
    if (bytes.includes(0)) return { uninspectable: "binary (contains a NUL byte)" };
    const content = bytes.toString("utf8");
    const lang = language(path, content);
    files.push({ path, content, shell: lang === "shell" });
    const dir = dirname(path);
    if (lang === "python") queue.push(...pythonImports(content, dir, cwd, at));
    else if (lang === "js") queue.push(...jsImports(content, dir, cwd));
    else if (lang === "shell") queue.push(...shellImports(content, cwd, at));
  }
  return { files };
}

/** The quoted single-line strings of a file, unescaped. */
export function literals(content: string): string[] {
  return [...content.matchAll(LITERAL)].map((m) => (m[1] ?? m[2] ?? m[3] ?? "").replace(/\\(.)/g, "$1")).filter(Boolean);
}

export type ScriptHit = { rule: Rule; file: string; value: string } | { uninspectable: string };

/** The first deny hit in the content of the scripts this command part runs (in folder `at`), or null. */
export function scriptHit(part: string, cwd: string, home: string, rules: Rule[], at = cwd): ScriptHit | null {
  const entries = scriptsRun(part, cwd, at, home);
  if (!entries.length) return null;
  const inspected = inspectScripts(entries, cwd, at);
  if ("uninspectable" in inspected) return inspected;
  for (const file of inspected.files) {
    const where = normalizePath(relative(cwd, file.path));
    for (const value of new Set(literals(file.content))) {
      const rule =
        denyHit({ toolName: "Read", toolInput: { file_path: resolve(at, value) }, cwd, home }, rules) ??
        denyHit({ toolName: "Bash", toolInput: { command: value }, cwd, home }, rules);
      if (rule) return { rule, file: where, value };
    }
    if (file.shell) {
      const hit = shellHit(file.content, cwd, home, rules);
      if (hit) return { ...hit, file: where };
    }
  }
  return null;
}

/** A shell script as one command: the whole content, then the first line that is denied. */
function shellHit(content: string, cwd: string, home: string, rules: Rule[]): { rule: Rule; value: string } | null {
  const bash = (command: string) => denyHit({ toolName: "Bash", toolInput: { command }, cwd, home }, rules);
  const whole = bash(content);
  if (!whole) return null;
  for (const line of content.split("\n")) {
    const rule = bash(line.trim());
    if (rule) return { rule, value: line.trim() };
  }
  return { rule: whole, value: content.trim().slice(0, 200) };
}
