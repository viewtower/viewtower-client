import { existsSync, readFileSync } from "node:fs";
import type { OrgProvider } from "../../services/company/sync";
import { dropPrior, peekPrior, savePrior } from "../shared/provider-prior";
import { writeFileIfChanged } from "../shared/skills";
import { opencodeConfigPath } from "./org-content";

// The company's AI provider in opencode.json: provider.viewtower with all models, and model as the default.
// The developer's previous model and provider.viewtower are saved and put back when the provider goes.

type Config = { model?: string; provider?: Record<string, unknown> };

export function writeOpencodeProvider(provider: OrgProvider | null, configPath = opencodeConfigPath()): void {
  const text = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  if (!text && !provider) return dropPrior("opencode");
  let config: Config;
  try {
    config = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${configPath} is not plain JSON, so the company provider was not added. Add it by hand.`);
  }
  if (provider) {
    savePrior("opencode", { model: config.model ?? null, "provider.viewtower": config.provider?.viewtower ?? null });
    config.provider = {
      ...config.provider,
      viewtower: {
        npm: "@ai-sdk/openai-compatible",
        name: "viewtower",
        options: { baseURL: `${provider.base_url.replace(/\/+$/, "")}/v1`, apiKey: provider.api_key },
        models: Object.fromEntries(provider.models.map((m) => [m.model, { name: m.label }])),
      },
    };
    config.model = `viewtower/${provider.default_model}`;
  } else {
    const prior = peekPrior("opencode");
    if (!prior) return;
    if (prior.model === null) delete config.model;
    else config.model = prior.model as string;
    const rest = { ...config.provider };
    if (prior["provider.viewtower"] === null) delete rest.viewtower;
    else rest.viewtower = prior["provider.viewtower"];
    if (Object.keys(rest).length) config.provider = rest;
    else delete config.provider;
  }
  writeFileIfChanged(configPath, JSON.stringify(config, null, 2) + "\n", provider ? 0o600 : undefined);
  if (!provider) dropPrior("opencode");
}
