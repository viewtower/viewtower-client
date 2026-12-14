// Imported first by tests that install or remove hooks: they write org content into the gateway folder, Claude, Codex
// and the home folder (~/.agents), so all point at a throwaway folder instead of the real ones.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "viewtower-isolated-"));
process.env.VIEWTOWER_GATEWAY_DIR = dir;
process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
process.env.CODEX_HOME = join(dir, "codex"); // never the real ~/.codex or ~/.agents: syncs and logouts write Codex org content
process.env.XDG_CONFIG_HOME = join(dir, "config"); // never the real opencode plugin or opencode.json
process.env.HOME = process.env.USERPROFILE = dir;
