import { createDatabaseClient, indexedDb } from "@clientdb/client";
import { schema } from "./schema";

export const dashboardDb = createDatabaseClient({ schema, storage: indexedDb(), load: "all" });
