import { createDatabaseClient } from "@clientdb/client";
import { mobxReactivity } from "@clientdb/mobx";
import { schema } from "./schema";

export const adminDb = createDatabaseClient({ schema, url: "/api/admin/sync", load: "lazy", readOnly: true, reactivity: mobxReactivity() });
