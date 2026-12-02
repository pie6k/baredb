// An app's engine module, for the `baredb migrate` CLI test.
import { issuesSchema } from "@baredb/fixtures";
import { createEngine } from "@baredb/server";
import { issuesPermissions } from "../issuesPermissions";

export const engine = createEngine({ schema: issuesSchema, permissions: issuesPermissions, database: process.env.BAREDB_CLI_DATABASE });
