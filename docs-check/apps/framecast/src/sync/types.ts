import type { EntitiesOf, ReadOnlyEntity } from "@clientdb/client";
import type { Schema } from "./schema";

export type DB = EntitiesOf<Schema>;
export type AdminPayment = ReadOnlyEntity<DB["Payment"]>;
export type AdminUser = ReadOnlyEntity<DB["User"]>;
