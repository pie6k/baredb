import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import * as mobx from "mobx";
import { createDatabaseClient, signals, type Reactivity } from "@clientdb/client";
import { mobxReactivity } from "@clientdb/mobx";
import { generateId, model, schema, t } from "@clientdb/schema";

/** Same shape as the legacy baseline: owner (100 rows) ← dog (N rows, 4 fields). */
const owner = model("owner", { id: t.id(), name: t.string(), updatedAt: t.timestamp().default(() => Date.now()) });
const dog = model("dog", { id: t.id(), name: t.string(), ownerId: t.uuid(), updatedAt: t.timestamp().default(() => Date.now()) });
const benchSchema = schema({ owner, dog }, (r) => [r.belongsTo(dog, "ownerId", owner, { as: "owner", inverse: "dogs" })]);

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with node --expose-gc");

function heap() {
  gc!();
  gc!();
  return process.memoryUsage().heapUsed;
}

interface Result {
  reactivity: string;
  N: number;
  ingestUsPerRow: number;
  createUsPerRow: number;
  heapBytesPerRow: number;
  hydrateUsPerEntity: number;
  firstIndexedQueryMs: number;
  queries100Ms: number;
  update100Ms: number;
  observedUpdateUs: number;
}

function bench(reactivity: Reactivity, N: number): Result {
  const owners = Array.from({ length: 100 }, (_, i) => [generateId(), `o${i}`, 0]);
  const rows = Array.from({ length: N }, (_, i) => [generateId(), `d${i}`, owners[i % 100]![0], i]);

  // Bulk ingest (bootstrap path).
  const db = createDatabaseClient({ schema: benchSchema, reactivity, network: false });
  db.$ingest("owner", owners);
  const m0 = heap();
  const t0 = performance.now();
  db.$ingest("dog", rows);
  const t1 = performance.now();
  const m1 = heap();
  void rows;

  // Optimistic creates (the legacy "create" path), on a separate client.
  const createDb = createDatabaseClient({ schema: benchSchema, reactivity, network: false });
  createDb.$ingest("owner", owners);
  const createN = Math.min(N, 20_000);
  const c0 = performance.now();
  for (let i = 0; i < createN; i++) createDb.dog.create({ name: `d${i}`, ownerId: owners[i % 100]![0] as string });
  const c1 = performance.now();

  const ownerId = owners[0]![0] as string;
  const q0 = performance.now();
  const count = db.owner.get(ownerId)!.dogs.count;
  const q1 = performance.now();
  if (count !== N / 100) throw new Error(`bad count ${count}`);

  const q2 = performance.now();
  for (let i = 0; i < 100; i++) void db.owner.get(owners[i]![0] as string)!.dogs.where({ name: `d${i}` }).count;
  const q3 = performance.now();

  const h0 = performance.now();
  const all = db.dog.all;
  const h1 = performance.now();

  const target = all[0]!;
  const u0 = performance.now();
  for (let i = 0; i < 100; i++) target.update({ name: `x${i}` });
  const u1 = performance.now();

  // Update propagation to an observed indexed collection + a field observer.
  let runs = 0;
  const dispose = db.$reactivity.effect(() => {
    void db.owner.get(ownerId)!.dogs.where({ name: "never" }).count;
    void target.name;
    runs++;
  });
  const o0 = performance.now();
  for (let i = 0; i < 1000; i++) target.name = `y${i}`;
  const o1 = performance.now();
  dispose();
  if (runs < 2) throw new Error("observer did not run");

  return {
    reactivity: reactivity.name,
    N,
    ingestUsPerRow: +(((t1 - t0) * 1000) / N).toFixed(3),
    createUsPerRow: +(((c1 - c0) * 1000) / createN).toFixed(2),
    heapBytesPerRow: Math.round((m1 - m0) / N),
    hydrateUsPerEntity: +(((h1 - h0) * 1000) / N).toFixed(3),
    firstIndexedQueryMs: +(q1 - q0).toFixed(2),
    queries100Ms: +(q3 - q2).toFixed(2),
    update100Ms: +(u1 - u0).toFixed(2),
    observedUpdateUs: +(((o1 - o0) * 1000) / 1000).toFixed(2),
  };
}

const sizes = (process.env.NS ?? "10000,50000,100000").split(",").map(Number);
const results: Result[] = [];
for (const reactivity of [signals, mobxReactivity(mobx)]) {
  bench(reactivity, 10_000); // warm-up
  for (const N of sizes) {
    const result = bench(reactivity, N);
    results.push(result);
    console.log(JSON.stringify(result));
  }
}

const legacy = readFileSync(new URL("./baseline/legacy-core.results.ndjson", import.meta.url), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as { N: number; createUsPerRow: number; heapBytesPerRow: number; firstIndexedQueryMs: number; queries100Ms: number; update100Ms: number });

console.log("\n| Backend | Rows | Ingest µs/row | Create µs/row (legacy) | Heap B/row (legacy) | Hydrate µs/entity | First indexed query ms (legacy) | 100 indexed queries ms (legacy) | 100 update() ms (legacy) | Observed field write µs |");
console.log("|---|---|---|---|---|---|---|---|---|---|");
for (const r of results) {
  const l = legacy.find((x) => x.N === r.N);
  const vs = (v: number, lv: number | undefined) => (lv === undefined ? `${v}` : `${v} (${lv})`);
  console.log(
    `| ${r.reactivity} | ${r.N.toLocaleString("en")} | ${r.ingestUsPerRow} | ${vs(r.createUsPerRow, l?.createUsPerRow)} | ${vs(r.heapBytesPerRow, l?.heapBytesPerRow)} | ${r.hydrateUsPerEntity} | ${vs(r.firstIndexedQueryMs, l?.firstIndexedQueryMs)} | ${vs(r.queries100Ms, l?.queries100Ms)} | ${vs(r.update100Ms, l?.update100Ms)} | ${r.observedUpdateUs} |`,
  );
}

mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(new URL("./results/client.json", import.meta.url), JSON.stringify({ node: process.version, date: new Date().toISOString(), results }, null, 2));
