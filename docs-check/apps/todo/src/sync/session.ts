import type { SyncSession } from "@clientdb/server";

export declare function getSyncSession(request: Request): Promise<SyncSession | null>;
