// An app's engine module, for the `clientdb migrate` CLI test.
import { issuesSchema } from "@clientdb/fixtures";
import { createEngine, migration } from "@clientdb/server";
import { issuesPermissions } from "../issuesPermissions";

export const engine = createEngine({
  schema: issuesSchema,
  permissions: issuesPermissions,
  database: process.env.CLIENTDB_CLI_DATABASE,
  retention: { log: "30d", archived: "90d" },
  migrations: [migration(1, { name: "issue-title", sql: `CREATE INDEX IF NOT EXISTS issue_title ON m_issue (title)` })],
});
