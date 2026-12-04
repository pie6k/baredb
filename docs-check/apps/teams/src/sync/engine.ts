import { createEngine, definePermissions } from "@clientdb/server";
import { schema } from "./schema";

export const engine = createEngine({ permissions: definePermissions(schema, [], { strict: false }) });
