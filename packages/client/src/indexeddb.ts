import { persistedWireRow, type AccessPlan, type LoadMode, type PersistDelta, type PersistRow, type SessionState, type WireRow, type WireTransaction } from "@clientdb/core";
import type { AnySchema } from "@clientdb/schema";
import type { ClientStorage, StorageOptions, StoredState } from "./storage";

export interface IndexedDbOptions {
  /**
   * Database name (default `"clientdb"`). Stored data remembers which viewer it belongs to; when the server
   * reports another viewer, the client deletes it and loads that viewer's data.
   */
  readonly name?: string;
  /** Defaults to `globalThis.indexedDB`; tests pass a fake-indexeddb factory. */
  readonly indexedDB?: IDBFactory;
}

export type IndexedDbStorage = ClientStorage & { readonly name: string; database(): Promise<IDBDatabase>; destroy(): Promise<void> };

interface StoredRow {
  readonly model: string;
  readonly id: string;
  readonly row: unknown[];
  readonly stamp: number;
  readonly hidden?: string[];
}

interface Meta {
  readonly syncId: string | null;
  readonly tokens: readonly string[];
  readonly plan: AccessPlan | null;
  readonly schemaHash: string;
  readonly modelHashes: Record<string, string>;
  readonly session?: SessionState;
}

interface OutboxEntry {
  readonly clientTransactionId: string;
  /** Insertion order across tabs. */
  readonly at: number;
  readonly tx: WireTransaction;
}

const ROWS = "rows";
const META = "meta";
const OUTBOX = "outbox";
/** The layout is fixed (it doesn't depend on the schema), so the version only changes with this file. */
const VERSION = 3;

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

let sequence = 0;

/**
 * IndexedDB persistence: one `rows` store keyed by `[model, id]` (server-confirmed rows with their stamps
 * and hidden fields), a `meta` record (sync id, tokens, access plan, schema and per-model hashes), and an `outbox` journal
 * with one record per transaction, shared by all tabs. Rows are written with relaxed durability, the
 * outbox with strict durability. Models whose shape changed are dropped and reported as stale.
 */
export function indexedDb(options: IndexedDbOptions = {}): (schema: AnySchema, storage?: StorageOptions) => IndexedDbStorage {
  return (schema: AnySchema, storage?: StorageOptions) => indexedDbStorage(schema, options, storage?.load ?? "schema");
}

function indexedDbStorage(schema: AnySchema, options: IndexedDbOptions, load: LoadMode): IndexedDbStorage {
  const name = options.name ?? "clientdb";
  const factory = options.indexedDB ?? globalThis.indexedDB;
  const models = Object.values(schema.meta).filter((m) => !m.serverOnly);
  let session: SessionState | undefined;
  // A model held otherwise than its schema says (all of a lazy model, or loads of an eager one) stores under another
  // hash, so its rows are refetched when the client's load mode changes.
  const held = (m: AnySchema["meta"][string]) => (load === "schema" ? m.load : load === "all" ? "eager" : "lazy");
  const modelHashes = Object.fromEntries(models.map((m) => [m.name, held(m) === m.load ? m.hash : `${m.hash}:${held(m)}`]));
  let db: Promise<IDBDatabase> | null = null;
  let writes = Promise.resolve();

  const open = () =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(name, VERSION);
      req.onupgradeneeded = () => {
        const database = req.result;
        // Rows can be fetched again; the outbox holds writes the server may never have seen.
        for (const name of [...database.objectStoreNames]) if (name !== OUTBOX) database.deleteObjectStore(name);
        database.createObjectStore(ROWS, { keyPath: ["model", "id"] }).createIndex("model", "model");
        database.createObjectStore(META);
        if (!database.objectStoreNames.contains(OUTBOX)) database.createObjectStore(OUTBOX, { keyPath: "clientTransactionId" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));

  /** Serializes writes so a later delta never lands before an earlier one. */
  const queue = (fn: (database: IDBDatabase) => Promise<void>) => {
    writes = writes.then(async () => fn(await open()));
    return writes;
  };

  const putRows = (os: IDBObjectStore, rows: readonly PersistRow[]) => {
    for (const r of rows) {
      if (!(r.model in modelHashes)) continue;
      if (r.row === null) os.delete([r.model, r.id]);
      else os.put({ model: r.model, id: r.id, row: [...r.row], stamp: r.stamp, ...(r.hidden ? { hidden: [...r.hidden] } : {}) } satisfies StoredRow);
    }
  };

  /** Models whose rows were dropped and not fetched again yet: their hash stays "stale" in every meta write. */
  let staleModels = new Set<string>();
  const storedHashes = () => ({ ...modelHashes, ...Object.fromEntries([...staleModels].map((n) => [n, "stale"])) });

  const meta = (m: { syncId: string | null; tokens: readonly string[]; plan: AccessPlan | null }): Meta => ({
    syncId: m.syncId,
    tokens: [...m.tokens],
    plan: m.plan,
    schemaHash: schema.hash,
    modelHashes: storedHashes(),
    ...(session !== undefined ? { session } : {}),
  });

  return {
    name,
    database: open,

    async load(): Promise<StoredState | null> {
      const database = await open();
      const stored = (await request(database.transaction(META).objectStore(META).get("meta"))) as Meta | undefined;
      session = stored?.session;
      if (!stored || stored.syncId === null) {
        const outbox = ((await request(database.transaction(OUTBOX).objectStore(OUTBOX).getAll())) as OutboxEntry[]).sort((a, b) => a.at - b.at).map((e) => e.tx);
        return outbox.length ? { rows: {}, tokens: [], plan: null, syncId: null, outbox, staleModels: [], session: stored?.session } : null;
      }
      const stale = models.filter((m) => stored.modelHashes[m.name] !== modelHashes[m.name]).map((m) => m.name);
      staleModels = new Set(stale);
      const gone = Object.keys(stored.modelHashes).filter((name) => !(name in modelHashes));
      if (stale.length || gone.length) {
        const tx = database.transaction([ROWS, META], "readwrite");
        const index = tx.objectStore(ROWS).index("model");
        for (const name of [...stale, ...gone]) {
          const keys = await request(index.getAllKeys(name));
          for (const key of keys) tx.objectStore(ROWS).delete(key);
        }
        tx.objectStore(META).put({ ...stored, modelHashes: storedHashes() }, "meta");
        await done(tx);
      }
      const rows: Record<string, WireRow[]> = {};
      const read = database.transaction([ROWS, OUTBOX]);
      const index = read.objectStore(ROWS).index("model");
      for (const m of models) {
        if (stale.includes(m.name)) continue;
        const stored = (await request(index.getAll(m.name))) as StoredRow[];
        if (stored.length) rows[m.name] = stored.map((r) => persistedWireRow({ model: r.model, id: r.id, row: r.row, stamp: r.stamp, ...(r.hidden ? { hidden: r.hidden } : {}) }));
      }
      const outbox = ((await request(read.objectStore(OUTBOX).getAll())) as OutboxEntry[]).sort((a, b) => a.at - b.at).map((e) => e.tx);
      return { rows, tokens: stored.tokens, plan: stored.plan, syncId: stored.syncId, outbox, staleModels: stale, session: stored.session };
    },

    write(delta: PersistDelta) {
      return queue(async (database) => {
        const tx = database.transaction([ROWS, META], "readwrite", { durability: "relaxed" });
        putRows(tx.objectStore(ROWS), delta.rows);
        tx.objectStore(META).put(meta(delta), "meta");
        await done(tx);
      });
    },

    writeAll(rows, m) {
      return queue(async (database) => {
        const tx = database.transaction([ROWS, META], "readwrite", { durability: "relaxed" });
        tx.objectStore(ROWS).clear();
        putRows(tx.objectStore(ROWS), rows);
        tx.objectStore(META).put(meta(m), "meta");
        await done(tx);
      });
    },

    async outbox() {
      const database = await open();
      const entries = (await request(database.transaction(OUTBOX).objectStore(OUTBOX).getAll())) as OutboxEntry[];
      return entries.sort((a, b) => a.at - b.at).map((e) => e.tx);
    },

    async outboxPut(transactions) {
      if (transactions.length === 0) return;
      const database = await open();
      const tx = database.transaction(OUTBOX, "readwrite", { durability: "strict" });
      const os = tx.objectStore(OUTBOX);
      for (const wire of transactions) os.put({ clientTransactionId: wire.clientTransactionId, at: Date.now() * 1000 + (sequence++ % 1000), tx: JSON.parse(JSON.stringify(wire)) } satisfies OutboxEntry);
      await done(tx);
    },

    async outboxDelete(ids) {
      if (ids.length === 0) return;
      const database = await open();
      const tx = database.transaction(OUTBOX, "readwrite", { durability: "strict" });
      for (const id of ids) tx.objectStore(OUTBOX).delete(id);
      await done(tx);
    },

    refetched(names) {
      for (const name of names) staleModels.delete(name);
      return queue(async (database) => {
        const tx = database.transaction(META, "readwrite");
        const store = tx.objectStore(META);
        const current = (await request(store.get("meta"))) as Meta | undefined;
        if (current) store.put({ ...current, modelHashes: storedHashes() }, "meta");
        await done(tx);
      });
    },

    setSession(next) {
      session = { viewer: next.viewer, claims: [...next.claims], readOnly: next.readOnly };
      return queue(async (database) => {
        const tx = database.transaction(META, "readwrite");
        const store = tx.objectStore(META);
        const current = (await request(store.get("meta"))) as Meta | undefined;
        store.put({ ...(current ?? meta({ syncId: null, tokens: [], plan: null })), session }, "meta");
        await done(tx);
      });
    },

    clear() {
      session = undefined;
      staleModels = new Set();
      return queue(async (database) => {
        const tx = database.transaction([ROWS, META, OUTBOX], "readwrite");
        for (const store of [ROWS, META, OUTBOX]) tx.objectStore(store).clear();
        await done(tx);
      });
    },

    async close() {
      await writes;
      if (db) (await db).close();
      db = null;
    },

    async destroy() {
      await this.close();
      await new Promise<void>((resolve, reject) => {
        const req = factory.deleteDatabase(name);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    },
  };
}
