import { createDatabaseClient, indexedDb, type EntitiesOf } from "@clientdb/client";
import { schema, type Schema } from "./schema";

export const db = createDatabaseClient({ schema, storage: indexedDb() });

export type DB = EntitiesOf<Schema>;
export type Todo = DB["Todo"];
export type Project = DB["Project"];
