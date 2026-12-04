import { definePermissions } from "@clientdb/server";
import { schema } from "../schema";

export const permissions = definePermissions(schema, [], { strict: false });
