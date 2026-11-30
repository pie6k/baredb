import type { AnySchema } from "@clientdb/schema";
import type { ClientCore, ServerChange } from "./client";
import type { WireTx } from "./protocol";
import type { ClientStorage } from "./storage";

export interface IndexedDbStorageOptions {
  /** One database per (user, tenant), e.g. `clientdb:<tenant>:<user>`. */
  readonly name: string;
  readonly schema: AnySchema;
  /** Defaults to `globalThis.indexedDB`; tests pass a fake-indexeddb factory. */
  readonly indexedDB?: IDBFactory;
}

interface StoredRow {
  readonly id: string;
  readonly row: unknown[];
  readonly rev: number;
  readonly groups: string[];
}

interface Meta {
  readonly lastSyncId: string | null;
  readonly groups: readonly string[];
  readonly schemaHash: string;
  readonly modelHashes: Record<string, string>;
}

const META = "_meta";
const OUTBOX = "_outbox";
const store = (model: string) => `m:${model}`;

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/**
 * IndexedDB persistence: one object store per model holding server-confirmed rows (with revision and
 * groups), a meta record (last sync id, groups, schema and per-model hashes) and the outbox. Server data
 * is written with relaxed durability; the outbox with strict durability. Models whose hash changed are
 * dropped and re-fetched; the rest of the database stays usable.
 */
export function indexedDbStorage(options: IndexedDbStorageOptions): ClientStorage & { database(): Promise<IDBDatabase>; destroy(): Promise<void> } {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  const models = Object.values(options.schema.meta).filter((m) => m.sync !== false);
  const version = 1 + models.length; // bumps when models are added
  let db: Promise<IDBDatabase> | null = null;
  let unsubscribe: (() => void)[] = [];
  let outboxTimer = false;
  let writes = Promise.resolve();
  const modelHashes = Object.fromEntries(models.map((m) => [m.name, m.hash]));

  const open = () =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(options.name, version);
      req.onupgradeneeded = () => {
        const database = req.result;
        for (const name of [META, OUTBOX]) if (!database.objectStoreNames.contains(name)) database.createObjectStore(name);
        for (const meta of models) {
          if (database.objectStoreNames.contains(store(meta.name))) continue;
          const os = database.createObjectStore(store(meta.name), { keyPath: "id" });
          os.createIndex("groups", "groups", { multiEntry: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));

  const readMeta = async (database: IDBDatabase): Promise<Meta | undefined> => request(database.transaction(META).objectStore(META).get("meta"));

  const persist = (changes: ServerChange[], meta: { lastSyncId: string | null; groups: string[] }) => {
    writes = writes.then(async () => {
      const database = await open();
      const names = [...new Set(changes.map((c) => store(c.model)))].filter((n) => database.objectStoreNames.contains(n));
      const tx = database.transaction([META, ...names], "readwrite", { durability: "relaxed" });
      for (const change of changes) {
        const name = store(change.model);
        if (!database.objectStoreNames.contains(name)) continue;
        const os = tx.objectStore(name);
        if (change.row === null) os.delete(change.id);
        else os.put({ id: change.id, row: [...change.row], rev: change.rev, groups: [...(change.groups ?? [])] } satisfies StoredRow);
      }
      tx.objectStore(META).put({ lastSyncId: meta.lastSyncId, groups: meta.groups, schemaHash: options.schema.hash, modelHashes } satisfies Meta, "meta");
      await done(tx);
    });
    return writes;
  };

  const saveOutbox = async (txs: readonly WireTx[]) => {
    const database = await open();
    const tx = database.transaction(OUTBOX, "readwrite", { durability: "strict" });
    tx.objectStore(OUTBOX).put(JSON.parse(JSON.stringify(txs)), "outbox");
    await done(tx);
  };

  return {
    database: open,

    attach(core: ClientCore, attachOptions?: { dump?: boolean }) {
      if (attachOptions?.dump) void persist(core.serverSnapshot(), { lastSyncId: core.lastSyncId, groups: [...core.groups] });
      unsubscribe.push(core.onServerChanges((changes, m) => void persist(changes, m)));
      unsubscribe.push(
        core.onOutboxChange(() => {
          if (outboxTimer) return;
          outboxTimer = true;
          queueMicrotask(() => {
            outboxTimer = false;
            void saveOutbox(core.unconfirmed());
          });
        }),
      );
    },

    async loadRelay() {
      const database = await open();
      return ((await request(database.transaction(OUTBOX).objectStore(OUTBOX).get("relay"))) as WireTx[] | undefined) ?? [];
    },

    async saveRelay(txs: readonly WireTx[]) {
      const database = await open();
      const tx = database.transaction(OUTBOX, "readwrite", { durability: "strict" });
      tx.objectStore(OUTBOX).put(JSON.parse(JSON.stringify(txs)), "relay");
      await done(tx);
    },

    async load(core: ClientCore, loadOptions?: { restoreOutbox?: boolean }) {
      const database = await open();
      const meta = await readMeta(database);
      if (!meta || meta.lastSyncId === null) return false;
      // Models whose shape changed are dropped (they will be re-fetched); unchanged models stay.
      const changed = models.filter((m) => meta.modelHashes[m.name] !== m.hash).map((m) => m.name);
      if (changed.length) {
        const tx = database.transaction([META, OUTBOX, ...changed.map(store)], "readwrite");
        for (const name of changed) tx.objectStore(store(name)).clear();
        // Without per-model catch-up, a changed schema needs a fresh bootstrap.
        tx.objectStore(META).delete("meta");
        tx.objectStore(OUTBOX).delete("outbox");
        await done(tx);
        return false;
      }
      const critical = models.filter((m) => m.load === "eager:critical");
      const rest = models.filter((m) => m.load !== "eager:critical");
      for (const m of [...critical, ...rest]) {
        const rows = (await request(database.transaction(store(m.name)).objectStore(store(m.name)).getAll())) as StoredRow[];
        if (rows.length) core.ingestWire(m.name, rows.map((r) => [...r.row, r.rev, r.groups]), false);
      }
      core.receive({ syncId: meta.lastSyncId, actions: [{ type: "groups", add: [...meta.groups], remove: [] }] });
      if (loadOptions?.restoreOutbox !== false) {
        const outbox = (await request(database.transaction(OUTBOX).objectStore(OUTBOX).get("outbox"))) as WireTx[] | undefined;
        if (outbox?.length) core.restoreOutbox(outbox);
      }
      return true;
    },

    saveOutbox,

    async close() {
      for (const fn of unsubscribe) fn();
      unsubscribe = [];
      await writes;
      if (db) (await db).close();
      db = null;
    },

    async destroy() {
      await this.close();
      await new Promise<void>((resolve, reject) => {
        const req = factory.deleteDatabase(options.name);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    },
  };
}
