import type { Migration } from "./types";
// Why a call was denied: the uninspectable detail, and the script, wildcard or search that a deny rule matched.
export const denyDetails: Migration = {
  id: "011-deny-details",
  up(db) {
    db.exec(`
      ALTER TABLE tool_calls ADD COLUMN inspect_error TEXT;
      ALTER TABLE tool_calls ADD COLUMN found_kind TEXT;
      ALTER TABLE tool_calls ADD COLUMN found_file TEXT;
      ALTER TABLE tool_calls ADD COLUMN found_value TEXT;
    `);
  },
};
