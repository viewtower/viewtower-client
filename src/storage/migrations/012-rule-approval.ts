import type { Migration } from "./types";

// Allow rules can ask the developer for approval. tool_calls is rebuilt because SQLite can't change a CHECK
// constraint: the decision gains 'needs_approval'. The call keeps the text of the rule that decided it and of
// the rules that asked (a JSON list), since a company sync renumbers the rules. rule_approvals are the "ask once" decisions; approval_passes let one exact call through.

export const ruleApproval: Migration = {
  id: "012-rule-approval",
  up(db) {
    const schema = (type: string) =>
      (
        db
          .prepare(`SELECT sql FROM sqlite_master WHERE type = ? AND tbl_name = 'tool_calls' AND sql IS NOT NULL`)
          .all(type) as Array<{
          sql: string;
        }>
      ).map((r) => r.sql);
    const [table] = schema("table");
    const indexes = schema("index");
    db.exec(table.replace("tool_calls", "tool_calls_new").replace("'would_deny'", "'would_deny', 'needs_approval'"));
    db.exec(`
      INSERT INTO tool_calls_new SELECT * FROM tool_calls;
      DROP TABLE tool_calls;
      ALTER TABLE tool_calls_new RENAME TO tool_calls;
      ${indexes.join(";\n")};
      ALTER TABLE tool_calls ADD COLUMN rule TEXT;
      UPDATE tool_calls SET rule = (SELECT rule FROM tool_rules WHERE id = rule_id
        AND effect = CASE WHEN decision IN ('denied', 'would_deny') THEN 'deny' ELSE 'allow' END);
      ALTER TABLE tool_calls ADD COLUMN approval TEXT;
      ALTER TABLE tool_calls ADD COLUMN approval_rules TEXT;
      ALTER TABLE tool_calls ADD COLUMN approved_at TEXT;
      ALTER TABLE tool_rules ADD COLUMN approval TEXT NOT NULL DEFAULT 'global'
        CHECK (approval IN ('global', 'ask_developer', 'ask_developer_once'));

      CREATE TABLE rule_approvals (
        key         TEXT PRIMARY KEY,
        rule        TEXT NOT NULL,
        mode        TEXT NOT NULL,
        approved_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE approval_passes (
        input_hash TEXT PRIMARY KEY,
        rules      TEXT NOT NULL,
        expires_at TEXT NOT NULL
      ) STRICT;
    `);
  },
};
