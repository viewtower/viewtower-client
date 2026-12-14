import { after, test } from "node:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { evaluate, type Rule } from "../src/services/tool-security/matching/engine";
import { loadDefaultRuleFile, parseRuleFile } from "../src/services/tool-security/rule-files/rule-file";
import { denyMessage } from "../src/services/tool-security/messages";

const HOME = process.platform === "win32" ? "C:\\Users\\me" : "/home/me";
const EXTRA_ALLOW = ["Shell(python3 *)", "Shell(node *)", "Shell(bash *)", "Shell(./run.sh)"];
const seedRules: Rule[] = [
  ...parseRuleFile(loadDefaultRuleFile())
    .flatMap((g) => g.rules.map((r) => ({ ...r, group_title: g.title })))
    .map((r, i) => ({ id: i + 1, effect: r.effect, rule: r.rule, note: r.note, group_title: r.group_title })),
  ...EXTRA_ALLOW.map((rule, i): Rule => ({ id: 1000 + i, effect: "allow", rule, note: null })),
];

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A real temp project with the given files (path -> content). */
function project(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), "vt-script-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

const bash = (cwd: string, command: string, inspectScripts?: boolean) =>
  evaluate({ toolName: "Bash", toolInput: { command }, cwd, home: HOME, inspectScripts }, seedRules);
const tool = (cwd: string, toolName: string, toolInput: unknown) => evaluate({ toolName, toolInput, cwd, home: HOME }, seedRules);

const SECRET_READ = `from pathlib import Path\ndata = Path(".env").read_text()\n`;

test("script reading .env is denied by the content of the script", () => {
  const dir = project({ ".env": "KEY=1", "scripts/analyze.py": SECRET_READ });
  const v = bash(dir, "python3 scripts/analyze.py", true);
  assert.ok(v.decision === "deny" && v.reason === "rule");
  assert.match(v.rule.rule, /\.env/);
  assert.equal(v.found?.kind, "script");
  assert.equal(v.found?.file, "scripts/analyze.py");
  assert.equal(v.found?.value, ".env");
  const message = denyMessage("Bash", v);
  assert.ok(message.includes("scripts/analyze.py") && message.includes(".env"));
});

test("script running a denied shell command is denied by that rule", () => {
  const dir = project({ "build.py": `import subprocess\nsubprocess.run("rm -rf build", shell=True)\n` });
  const v = bash(dir, "python3 build.py", true);
  assert.ok(v.decision === "deny" && v.reason === "rule");
  assert.match(v.rule.rule, /^Shell\(rm/);
});

test("clean script is allowed", () => {
  const dir = project({ "hello.py": `print("hello")\n` });
  assert.equal(bash(dir, "python3 hello.py", true).decision, "allow");
});

test("shell script with cat .env is denied when run directly or with bash", () => {
  const dir = project({ "run.sh": "#!/bin/sh\ncat .env\n", ".env": "KEY=1" });
  const direct = bash(dir, "./run.sh", true);
  assert.ok(direct.decision === "deny" && direct.reason === "rule");
  const viaBash = bash(dir, "bash run.sh", true);
  assert.ok(viaBash.decision === "deny" && viaBash.reason === "rule");
});

test("local imports are followed: python, js and shell", () => {
  const py = project({
    "main.py": "from helpers import load\nload()\n",
    "helpers.py": SECRET_READ,
    ".env": "KEY=1",
  });
  const pyV = bash(py, "python3 main.py", true);
  assert.ok(pyV.decision === "deny" && pyV.reason === "rule");
  assert.equal(pyV.found?.file, "helpers.py");

  const js = project({
    "main.js": `const h = require("./h");\n`,
    "h.js": `const fs = require("fs");\nfs.readFileSync(".env");\n`,
    ".env": "KEY=1",
  });
  const jsV = bash(js, "node main.js", true);
  assert.ok(jsV.decision === "deny" && jsV.reason === "rule");
  assert.equal(jsV.found?.file, "h.js");

  const sh = project({ "run.sh": "source ./lib.sh\n", "lib.sh": "cat .env\n", ".env": "KEY=1" });
  const shV = bash(sh, "bash run.sh", true);
  assert.ok(shV.decision === "deny" && shV.reason === "rule");
  assert.equal(shV.found?.file, "lib.sh");
});

test("import cycle terminates and clean files are allowed", () => {
  const dir = project({ "a.py": "import b\nprint('a')\n", "b.py": "import a\nprint('b')\n" });
  assert.equal(bash(dir, "python3 a.py", true).decision, "allow");
});

test("python -m module resolves to a local file", () => {
  const dir = project({ "tools/dump.py": SECRET_READ, ".env": "KEY=1" });
  const v = bash(dir, "python3 -m tools.dump", true);
  assert.ok(v.decision === "deny" && v.reason === "rule");
  assert.equal(v.found?.file, join("tools", "dump.py"));
});

test("package imports are not followed", () => {
  const dir = project({ "main.py": "import requests\nprint(1)\n" });
  assert.equal(bash(dir, "python3 main.py", true).decision, "allow");
});

test("uninspectable scripts are denied: over 1 MB, binary, or more than 50 files", () => {
  const big = project({ "big.py": "# " + "a".repeat(1024 * 1024) + "\n" });
  const bigV = bash(big, "python3 big.py", true);
  assert.ok(bigV.decision === "deny" && bigV.reason === "uninspectable");
  assert.ok(denyMessage("Bash", bigV).includes("Script inspection"));

  const binary = project({ "bin.py": Buffer.from([0x70, 0x72, 0x69, 0x6e, 0x74, 0x00]) });
  const binV = bash(binary, "python3 bin.py", true);
  assert.ok(binV.decision === "deny" && binV.reason === "uninspectable");

  // A chain of n files, each importing the next.
  const chain = (n: number) => {
    const files: Record<string, string> = {};
    for (let i = 0; i < n; i++) files[`f${i}.py`] = i < n - 1 ? `import f${i + 1}\n` : "print(1)\n";
    return bash(project(files), "python3 f0.py", true);
  };
  assert.equal(outcome(chain(50)), "allow");
  assert.equal(outcome(chain(51)), "deny:uninspectable");
});

test(
  "unreadable script is uninspectable, not an error",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  () => {
    const dir = project({ "s.py": SECRET_READ });
    chmodSync(join(dir, "s.py"), 0o000);
    assert.equal(outcome(bash(dir, "python3 s.py", true)), "deny:uninspectable");
  }
);

test("python -m package runs its __main__.py", () => {
  const dir = project({ "tools/__init__.py": "", "tools/__main__.py": SECRET_READ, ".env": "KEY=1" });
  const v = bash(dir, "python3 -m tools", true);
  assert.ok(v.decision === "deny" && v.reason === "rule");
  assert.equal(v.found?.file, join("tools", "__main__.py"));
});

test("interpreter option values are not taken as the script", () => {
  const dir = project({ "scripts/analyze.py": SECRET_READ, "main.js": `require("fs").readFileSync(".env");\n`, "x.js": "" });
  assert.equal(outcome(bash(dir, "python3 -W ignore scripts/analyze.py", true)), "deny:rule");
  assert.equal(outcome(bash(dir, "python3 -X dev scripts/analyze.py", true)), "deny:rule");
  assert.equal(outcome(bash(dir, "node -r ./x main.js", true)), "deny:rule");
  const preload = project({ "pre.js": `require("fs").readFileSync(".env");\n`, "main.js": "" });
  assert.equal(outcome(bash(preload, "node -r ./pre.js main.js", true)), "deny:rule");
  assert.equal(outcome(bash(preload, "node --require=./pre.js main.js", true)), "deny:rule");
});

test("a cd earlier in the command moves the script lookup", () => {
  const dir = project({ "scripts/analyze.py": SECRET_READ, ".env": "KEY=1" });
  const v = bash(dir, "cd scripts && python3 analyze.py", true);
  assert.ok(v.decision === "deny" && v.reason === "rule");
  assert.equal(v.found?.file, join("scripts", "analyze.py"));
});

test("missing script is not content-checked", () => {
  const dir = project({ ".env": "KEY=1" });
  assert.equal(bash(dir, "python3 nope.py", true).decision, "allow");
});

test("script inspection is off unless enabled", () => {
  const dir = project({ "scripts/analyze.py": SECRET_READ, ".env": "KEY=1" });
  assert.equal(bash(dir, "python3 scripts/analyze.py", false).decision, "allow");
  assert.equal(bash(dir, "python3 scripts/analyze.py").decision, "allow");
});

test("wildcards expand and are checked against deny rules", () => {
  const dir = project({ ".env": "KEY=1", "README.md": "# hi\n" });
  const glob = bash(dir, "cat .en?");
  assert.ok(glob.decision === "deny" && glob.reason === "rule");
  assert.equal(glob.found?.kind, "wildcard");
  const bracket = bash(dir, "head .[e]nv");
  assert.ok(bracket.decision === "deny" && bracket.reason === "rule");
  assert.equal(outcome(bash(dir, "cat *.md")), "allow");
  assert.equal(outcome(bash(dir, "cat *")), "allow");
});

test("quoted wildcards are not expanded, brace groups are", () => {
  const dir = project({ ".env": "KEY=1", "README.md": "# hi\n" });
  assert.equal(outcome(bash(dir, "grep '.*' README.md")), "allow");
  assert.equal(outcome(bash(dir, 'cat ".e"*')), "deny:rule");
  const braces = bash(dir, "cat .{e,}nv");
  assert.ok(braces.decision === "deny" && braces.reason === "rule");
  assert.equal(braces.found?.value, ".env");
  assert.equal(outcome(bash(dir, "cat '.{e,}nv'")), "allow");
});

test("wildcards do not match dotfiles unless the pattern has a dot", () => {
  const dir = project({ ".env": "KEY=1" });
  assert.equal(outcome(bash(dir, "cat *")), "allow");
  assert.equal(bash(dir, "cat .e*").decision, "deny");
});

test("recursive search that would read a secret file is denied", () => {
  const dir = project({ ".env": "KEY=1", "src/app.ts": "export const a = 1;\n", "README.md": "# hi\n" });
  const folder = bash(dir, "grep -r KEY .");
  assert.ok(folder.decision === "deny" && folder.reason === "rule");
  assert.equal(folder.found?.kind, "search");
  const noFolder = bash(dir, "grep -rn KEY");
  assert.ok(noFolder.decision === "deny" && noFolder.reason === "rule");
  assert.equal(outcome(bash(dir, "grep -r KEY src")), "allow");
  assert.equal(outcome(bash(dir, "grep KEY README.md")), "allow");
  assert.equal(outcome(bash(dir, "rg KEY")), "allow");
  const hidden = bash(dir, "rg --hidden KEY");
  assert.ok(hidden.decision === "deny" && hidden.reason === "rule");
  const uu = bash(dir, "rg -uu KEY");
  assert.ok(uu.decision === "deny" && uu.reason === "rule");
  assert.match(denyMessage("Bash", uu), /The search would read `\.env`\. Search a narrower folder instead\./);
});

test("search option values are not taken as the pattern or folder", () => {
  const dir = project({ ".env": "KEY=1", "src/app.ts": "export const a = 1;\n" });
  assert.equal(outcome(bash(dir, "grep -r --max-count 5 KEY")), "deny:rule");
  assert.equal(outcome(bash(dir, "grep -r --context 2 KEY")), "deny:rule");
  assert.equal(outcome(bash(dir, "rg --hidden -M 100 KEY")), "deny:rule");
  assert.equal(outcome(bash(dir, "grep -r --context 2 KEY src")), "allow");
  // An unknown option value leaves a folder that does not exist: the search folder itself is checked too.
  assert.equal(outcome(bash(dir, "grep -r --unknown 2 KEY")), "deny:rule");
});

test("secret inside node_modules is not reached by a recursive search", () => {
  const dir = project({ "node_modules/pkg/.env": "KEY=1", "index.ts": "export {};\n" });
  assert.equal(outcome(bash(dir, "grep -r KEY .")), "allow");
});

test("Grep tool searches that would read a secret file are denied", () => {
  const dir = project({ ".env": "KEY=1", "src/app.ts": "export {};\n" });
  const withPath = tool(dir, "Grep", { pattern: "KEY", path: dir });
  assert.ok(withPath.decision === "deny" && withPath.reason === "rule");
  assert.equal(withPath.found?.kind, "search");
  const noPath = tool(dir, "Grep", { pattern: "KEY" });
  assert.ok(noPath.decision === "deny" && noPath.reason === "rule");
  assert.equal(outcome(tool(dir, "Grep", { pattern: "KEY", glob: "*.ts" })), "allow");
  assert.equal(outcome(tool(dir, "Grep", { pattern: "KEY", type: "js" })), "allow");
});

test("a cd that fails, uses a variable or runs in a subshell does not hide the script or wildcard", () => {
  const dir = project({ ".env": "KEY=1", "scripts/analyze.py": SECRET_READ, "sub/x.txt": "" });
  assert.equal(outcome(bash(dir, "cd $PWD && python3 scripts/analyze.py", true)), "deny:rule");
  assert.equal(outcome(bash(dir, "cd nope; python3 scripts/analyze.py", true)), "deny:rule");
  assert.equal(outcome(bash(dir, "cd nope; cat .en?")), "deny:rule");
  assert.equal(outcome(bash(dir, "cd sub | true; python3 scripts/analyze.py", true)), "deny:rule");
  assert.equal(outcome(bash(dir, "cd sub | true; cat .en?")), "deny:rule");
});

test("script paths are expanded like the shell: wildcards, braces, backslash escapes", () => {
  const dir = project({ ".env": "KEY=1", "scripts/analyze.py": SECRET_READ, "run.sh": "#!/bin/sh\ncat .env\n" });
  assert.equal(outcome(bash(dir, "python3 scripts/analy*.py", true)), "deny:rule");
  assert.equal(outcome(bash(dir, "python3 scripts/{analyze,x}.py", true)), "deny:rule");
  assert.equal(outcome(bash(dir, "python3 scripts/analyze\\.py", true)), "deny:rule");
  assert.equal(outcome(bash(dir, "bash ru?.sh", true)), "deny:rule");
  const direct = bash(dir, "./ru?.sh", true);
  assert.ok(direct.decision === "deny" && direct.reason === "rule");
  assert.equal(direct.found?.kind, "script");
});

test("grep -d recurse is a recursive search", () => {
  const dir = project({ ".env": "KEY=1" });
  assert.equal(outcome(bash(dir, "grep -d recurse KEY .")), "deny:rule");
  assert.equal(outcome(bash(dir, "grep --directories=recurse KEY .")), "deny:rule");
  assert.equal(outcome(bash(dir, "grep --directories recurse KEY .")), "deny:rule");
  assert.equal(outcome(bash(dir, "grep -d skip KEY .")), "allow");
});

test("python runs the parent package __init__.py of a dotted module", () => {
  const dir = project({ ".env": "KEY=1", "tools/__init__.py": SECRET_READ, "tools/dump.py": "print(1)\n" });
  const v = bash(dir, "python3 -m tools.dump", true);
  assert.ok(v.decision === "deny" && v.reason === "rule");
  assert.equal(v.found?.file, join("tools", "__init__.py"));
  const pkg = { ".env": "KEY=1", "pkg/__init__.py": SECRET_READ, "pkg/mod.py": "def f(): pass\n" };
  assert.equal(outcome(bash(project({ ...pkg, "main.py": "from pkg.mod import f\n" }), "python3 main.py", true)), "deny:rule");
  assert.equal(outcome(bash(project({ ...pkg, "main.py": "import pkg.mod\n" }), "python3 main.py", true)), "deny:rule");
});

test("python -m written as -mmod or in a flag cluster", () => {
  const dir = project({ ".env": "KEY=1", "tools/dump.py": SECRET_READ });
  assert.equal(outcome(bash(dir, "python3 -mtools.dump", true)), "deny:rule");
  assert.equal(outcome(bash(dir, "python3 -Bm tools.dump", true)), "deny:rule");
});

test("a negated Grep tool glob does not hide a secret file", () => {
  const dir = project({ ".env": "KEY=1", "src/app.ts": "export {};\n" });
  assert.equal(outcome(tool(dir, "Grep", { pattern: "KEY", glob: "!*.ts" })), "deny:rule");
  assert.equal(outcome(tool(dir, "Grep", { pattern: "KEY", glob: "{*.ts,!*.md}" })), "deny:rule");
});

/** The decision in one string: "allow", or "deny:rule" / "deny:uninspectable" / "deny:unlisted". */
function outcome(v: ReturnType<typeof bash>): string {
  return v.decision === "allow" ? "allow" : `${v.decision}:${v.decision === "deny" ? v.reason : ""}`;
}
