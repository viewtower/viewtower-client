import { deleteSettings, getSetting, setSetting } from "../../storage/tables/settings";

// The developer's own values, saved before the company provider overwrites them. Stored under provider:prior:<tool>,
// outside company:, so logout's cleanup keeps them until they are restored. A null value means "was not set".

const key = (tool: string) => `provider:prior:${tool}`;

/** Saves only when none is stored yet, so our own values never become the "prior". */
export function savePrior(tool: string, values: Record<string, unknown>): void {
  if (getSetting(key(tool)) === undefined) setSetting(key(tool), JSON.stringify(values));
}

export function hasPrior(tool: string): boolean {
  return getSetting(key(tool)) !== undefined;
}

/** The saved values; undefined when none were saved. Stays stored: drop it only after the restore was written. */
export function peekPrior(tool: string): Record<string, unknown> | undefined {
  const raw = getSetting(key(tool));
  return raw === undefined ? undefined : JSON.parse(raw);
}

export function updatePrior(tool: string, values: Record<string, unknown>): void {
  setSetting(key(tool), JSON.stringify(values));
}

export function dropPrior(tool: string): void {
  deleteSettings(key(tool));
}
