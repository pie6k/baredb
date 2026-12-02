// An app's engine module, for the `clientdb migrate` CLI test.
import { issuesSchema } from "@clientdb/fixtures";
import { createEngine } from "@clientdb/server";
import { issuesPermissions } from "../issuesPermissions";

export const engine = createEngine({ schema: issuesSchema, permissions: issuesPermissions, database: process.env.CLIENTDB_CLI_DATABASE });
