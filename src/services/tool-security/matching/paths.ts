import { existsSync, readdirSync, statSync, type Dirent } from "node:fs";
import { basename, join, parse, relative, resolve, sep } from "node:path";
import { denyHit, type Rule } from "./engine";
import { globToRegex, normalizePath } from "./pattern";
import { rawArgs, splitArgs, unquote } from "./script";

// Checks that look past the command text: a shell wildcard that expands to a file a deny rule
// covers, and a recursive search that would read one. Both ask denyHit as if each file were Read.

export interface GapHit {
  rule: Rule;
  value: string;
  kind: "wildcard" | "search";
}

const IS_WINDOWS = process.platform === "win32";
const WILDCARD = /[*?[]/;
const MAX_EXPANSIONS = 1000;
// ponytail: walk stops at 5000 entries and allows; raise the cap or index if big repos leak
const MAX_WALK = 5000;
const SKIP_DIRS = new Set(["node_modules", ".git"]);
const VALUE_OPTS = new Set([
  "-e",
  "-f",
  "-m",
  "-A",
  "-B",
  "-C",
  "-d",
  "-D",
  "-g",
  "-t",
  "--regexp",
  "--file",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--exclude-from",
  "--glob",
  "--type",
  "--max-count",
  "--context",
  "--after-context",
  "--before-context",
  "--directories",
  "--devices",
  "--label",
  "--binary-files",
]);
// rg only: grep's -r and -T take no value.
const RG_VALUE_OPTS = new Set([
  "-r",
  "--replace",
  "-T",
  "--type-not",
  "--type-add",
  "--type-clear",
  "-M",
  "--max-columns",
  "--max-depth",
  "--maxdepth",
  "-j",
  "--threads",
  "-E",
  "--encoding",
  "--max-filesize",
  "--ignore-file",
  "--iglob",
  "--pre",
  "--pre-glob",
  "--sort",
  "--sortr",
  "--engine",
  "--path-separator",
  "--colors",
  "--context-separator",
  "--field-match-separator",
  "--field-context-separator",
]);

function expandHome(p: string, home: string): string {
  return p === "~" || p.startsWith("~/") ? home + p.slice(1) : p;
}

function rel(cwd: string, path: string): string {
  return relative(cwd, path) || path;
}

function readEntries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A deny rule that covers this file as if it were read, or null. */
function readDeny(path: string, cwd: string, home: string, rules: Rule[]): Rule | null {
  return denyHit({ toolName: "Read", toolInput: { file_path: path }, cwd, home }, rules);
}

/** One path segment as a regex. Shell-style: * ? and [class]; a leading dot needs a leading dot. */
function segmentRegex(seg: string): RegExp {
  let out = "";
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    const close = c === "[" ? seg.indexOf("]", i + 1) : -1;
    if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (close > i + 1) {
      out += `[${seg.slice(i + 1, close).replace(/^!/, "^")}]`;
      i = close;
    } else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, IS_WINDOWS ? "i" : "");
}

/** The folder and every folder below it, skipping node_modules and .git. */
function subdirs(dir: string): string[] {
  const out = [dir];
  for (let i = 0; i < out.length && out.length < MAX_EXPANSIONS; i++) {
    for (const entry of readEntries(out[i])) {
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) out.push(join(out[i], entry.name));
    }
  }
  return out;
}

/** The existing paths a shell wildcard argument expands to (at most 1000). */
export function expandWildcards(arg: string, cwd: string, home: string): string[] {
  if (!WILDCARD.test(arg)) return [];
  const abs = resolve(cwd, expandHome(arg, home));
  const { root } = parse(abs);
  let current = [root];
  for (const seg of abs.slice(root.length).split(sep)) {
    if (!seg) continue;
    const next: string[] = [];
    if (seg === "**") {
      for (const dir of current) next.push(...subdirs(dir));
    } else if (!WILDCARD.test(seg)) {
      for (const dir of current) next.push(join(dir, seg));
    } else {
      const re = segmentRegex(seg);
      for (const dir of current) {
        for (const entry of readEntries(dir)) {
          if (re.test(entry.name) && (!entry.name.startsWith(".") || seg.startsWith("."))) {
            next.push(join(dir, entry.name));
          }
        }
      }
    }
    current = next.slice(0, MAX_EXPANSIONS);
  }
  return current.filter((p) => existsSync(p)).slice(0, MAX_EXPANSIONS);
}

/** The words a {a,b} brace group expands to (every group, nested too), at most 1000. */
export function expandBraces(word: string): string[] {
  const group = /\{([^{}]*,[^{}]*)\}/.exec(word);
  if (!group) return [word];
  const head = word.slice(0, group.index);
  const tail = word.slice(group.index + group[0].length);
  return group[1]
    .split(",")
    .flatMap((alt) => expandBraces(head + alt + tail))
    .slice(0, MAX_EXPANSIONS);
}

/** A deny hit on an expanded wildcard or brace argument of the command part (run in folder `at`), or null. */
export function wildcardHit(part: string, cwd: string, home: string, rules: Rule[], at = cwd): GapHit | null {
  for (const token of rawArgs(part).slice(1)) {
    // The shell does not expand quoted wildcards or braces.
    const bare = token.replace(/"[^"]*"|'[^']*'/g, "");
    const words = /\{[^{}]*,[^{}]*\}/.test(bare) ? expandBraces(unquote(token)) : [unquote(token)];
    for (const word of words) {
      const paths = WILDCARD.test(bare)
        ? expandWildcards(word, at, home)
        : words.length > 1
          ? [resolve(at, expandHome(word, home))]
          : [];
      for (const path of paths) {
        const rule = readDeny(path, cwd, home, rules);
        if (rule) return { rule, value: rel(cwd, path), kind: "wildcard" };
      }
    }
  }
  return null;
}

function isRecursiveGrepFlag(arg: string): boolean {
  return (
    arg === "-r" ||
    arg === "-R" ||
    arg === "--recursive" ||
    arg === "--dereference-recursive" ||
    (/^-[a-zA-Z]+$/.test(arg) && /[rR]/.test(arg))
  );
}

/** The folders a recursive grep or rg would search (absolute), or null when the part is not one. */
export function searchFolders(part: string, cwd: string, home: string): string[] | null {
  const args = splitArgs(part);
  const name = basename(args[0] ?? "");
  const rg = name === "rg";
  if (/^(e|f)?grep$/.test(name)) {
    const recurse = (a: string, i: number) =>
      isRecursiveGrepFlag(a) ||
      a === "--directories=recurse" ||
      ((a === "-d" || a === "--directories") && args[i + 1] === "recurse");
    if (!args.some(recurse)) return null;
  } else if (rg) {
    if (!args.some((a) => a === "--hidden" || a === "--no-ignore" || a === "-." || /^-u+$/.test(a))) return null;
  } else return null;

  const positional: string[] = [];
  let patternGiven = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      positional.push(a);
      continue;
    }
    const flag = a.split("=")[0];
    if (flag === "-e" || flag === "-f" || flag === "--regexp" || flag === "--file") patternGiven = true;
    if (VALUE_OPTS.has(a) || (rg && RG_VALUE_OPTS.has(a))) i++;
  }
  const folders = (patternGiven ? positional : positional.slice(1)).map((f) => resolve(cwd, expandHome(f, home)));
  // A folder that does not exist may be an option value this parser does not know: search the folder itself too.
  return folders.length && folders.every((f) => existsSync(f)) ? folders : [...folders, cwd];
}

/** The glob of the Grep tool as a file filter: a glob without "/" matches the file name. One {a,b} group is allowed. */
function globFilter(glob: string): (relPath: string) => boolean {
  const braces = /\{([^{}]*)\}/.exec(glob);
  const variants = braces ? braces[1].split(",").map((alt) => glob.replace(braces[0], alt)) : [glob];
  const regexes = variants.map((v) => globToRegex(v, "path", IS_WINDOWS));
  return (relPath) => {
    const p = normalizePath(relPath);
    const target = glob.includes("/") ? p : p.slice(p.lastIndexOf("/") + 1);
    return regexes.some((re) => re.test(target));
  };
}

/** The first file under the folder (or the folder itself) that a deny rule covers, or null. */
function walkHit(
  folder: string,
  cwd: string,
  home: string,
  rules: Rule[],
  filter?: (relPath: string) => boolean
): { rule: Rule; value: string } | null {
  const top = readDeny(folder, cwd, home, rules);
  if (top) return { rule: top, value: rel(cwd, folder) };
  let budget = MAX_WALK;
  const stack = [folder];
  while (stack.length) {
    const dir = stack.pop() as string;
    for (const entry of readEntries(dir)) {
      if (--budget < 0) return null;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(path);
      } else if (entry.isFile() && (!filter || filter(relative(folder, path)))) {
        const rule = readDeny(path, cwd, home, rules);
        if (rule) return { rule, value: rel(cwd, path) };
      }
    }
  }
  return null;
}

/** A deny hit inside a folder that a recursive grep or rg of the command part would search, or null. */
export function searchHit(part: string, cwd: string, home: string, rules: Rule[], at = cwd): GapHit | null {
  for (const folder of searchFolders(part, at, home) ?? []) {
    const hit = walkHit(folder, cwd, home, rules);
    if (hit) return { rule: hit.rule, value: hit.value, kind: "search" };
  }
  return null;
}

/** A deny hit inside the folder the Grep tool searches (its path, filtered by glob). Type filters and single files are not walked. */
export function grepToolHit(toolInput: unknown, cwd: string, home: string, rules: Rule[]): GapHit | null {
  const input = (toolInput ?? {}) as { path?: unknown; glob?: unknown; type?: unknown };
  if (input.type) return null;
  const raw = typeof input.path === "string" && input.path.trim() ? input.path : ".";
  const folder = resolve(cwd, expandHome(raw, home));
  if (!isDirectory(folder)) return null;
  // A "!" glob excludes files in rg: walk everything instead of guessing what is left.
  const filter = typeof input.glob === "string" && input.glob && !input.glob.includes("!") ? globFilter(input.glob) : undefined;
  const hit = walkHit(folder, cwd, home, rules, filter);
  return hit ? { rule: hit.rule, value: hit.value, kind: "search" } : null;
}
