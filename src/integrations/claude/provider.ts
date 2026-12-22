import { chmodSync, existsSync } from "node:fs";
import type { OrgProvider } from "../../services/company/sync";
import { readSettings, writeSettings } from "../shared/settings";
import { dropPrior, hasPrior, peekPrior, savePrior } from "../shared/provider-prior";
import { defaultSettingsPath } from "./settings";

// The company's AI provider in ~/.claude/settings.json: endpoint, key, model slots and the model picker.
// The developer's previous values are saved and put back when the provider goes. Other keys stay as they are.

const ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
];
type Settings = Record<string, unknown> & { env?: Record<string, unknown> };

function set(settings: Settings, name: string, value: unknown): void {
  if (name.startsWith("env.")) {
    const env = (settings.env ??= {});
    if (value === null) delete env[name.slice(4)];
    else env[name.slice(4)] = value;
    if (!Object.keys(env).length) delete settings.env;
  } else if (value === null) delete settings[name];
  else settings[name] = value;
}

/** Applies the provider, or with null restores the saved values (nothing saved: nothing to do). Writes only on change. */
export function writeClaudeProvider(provider: OrgProvider | null, path = defaultSettingsPath()): void {
  if (!provider && !existsSync(path)) return dropPrior("claude");
  const settings = readSettings(path) as Settings;
  const before = JSON.stringify(settings);
  const backup = !hasPrior("claude"); // later copies would hold the company's key
  if (provider) {
    const names = [...ENV_KEYS.map((k) => `env.${k}`), "model", "modelPicker"];
    const current = (name: string) => (name.startsWith("env.") ? settings.env?.[name.slice(4)] : settings[name]) ?? null;
    savePrior("claude", Object.fromEntries(names.map((n) => [n, current(n)])));
    const slot = provider.default_model;
    const values: Record<string, unknown> = {
      "env.ANTHROPIC_BASE_URL": provider.base_url,
      "env.ANTHROPIC_AUTH_TOKEN": provider.api_key,
      "env.ANTHROPIC_API_KEY": "",
      "env.ANTHROPIC_DEFAULT_OPUS_MODEL": slot,
      "env.ANTHROPIC_DEFAULT_SONNET_MODEL": slot,
      "env.ANTHROPIC_DEFAULT_HAIKU_MODEL": slot,
      model: slot,
      modelPicker: { options: provider.models.map((m) => ({ model: m.model, label: m.label })), replaceBuiltInOptions: true },
    };
    for (const [name, value] of Object.entries(values)) set(settings, name, value);
  } else {
    const prior = peekPrior("claude");
    if (!prior) return;
    for (const [name, value] of Object.entries(prior)) set(settings, name, value);
  }
  if (provider && existsSync(path)) chmodSync(path, 0o600);
  if (JSON.stringify(settings) !== before) writeSettings(path, settings, { backup, mode: provider ? 0o600 : undefined });
  if (!provider) dropPrior("claude");
}
