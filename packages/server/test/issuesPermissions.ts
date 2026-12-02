import { issuesSchema } from "@clientdb/fixtures";
import { definePermissions } from "@clientdb/server";
import * as modelRules from "./issuesRules";

export { isAdmin, isMember } from "./issuesRules/team";

/** Permissions for the issues example (design doc §3.5), one file per model in `./issuesRules`. */
export const issuesPermissions = definePermissions(issuesSchema, modelRules);
