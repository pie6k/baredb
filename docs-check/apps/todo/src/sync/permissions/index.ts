import { definePermissions } from "@clientdb/server";
import { schema } from "../schema";
import { commentRules } from "./comment";
import { memberRules } from "./member";
import { projectRules } from "./project";
import { todoRules } from "./todo";
import { userRules } from "./user";

export const permissions = definePermissions(schema, [userRules, projectRules, memberRules, todoRules, commentRules]);
