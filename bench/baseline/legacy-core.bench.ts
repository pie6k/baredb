import { createClientDb, defineEntity } from "/agent/repos/clientdb/core/index";
import { performance } from "node:perf_hooks";

interface Owner { id: string; name: string; updatedAt: Date }
interface Dog { id: string; name: string; owner_id: string; updatedAt: Date }
let n = 0;
const owner = defineEntity<Owner>({ name: "owner", fields: ["id", "name", "updatedAt"], getDefaultValues: () => ({ id: `${++n}`, updatedAt: new Date() }) });
const dog = defineEntity<Dog>({ name: "dog", fields: ["id", "name", "owner_id", "updatedAt"], getDefaultValues: () => ({ id: `${++n}`, updatedAt: new Date() }) })
  .addView((d, { db }) => ({ get owner() { return db.entity(owner).findById(d.owner_id); } }));

const gc = (globalThis as any).gc as () => void;
const results: any[] = [];
for (const N of (process.env.NS ?? "10000").split(",").map(Number)) {
  const db = createClientDb([owner, dog]);
  const owners = Array.from({ length: 100 }, (_, i) => db.entity(owner).create({ name: "o" + i }));
  gc(); const m0 = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) db.entity(dog).create({ name: "d" + i, owner_id: owners[i % 100].id });
  const t1 = performance.now();
  gc(); const m1 = process.memoryUsage().heapUsed;
  const q0 = performance.now();
  const c = db.entity(dog).query({ owner_id: owners[0].id }).count;
  const q1 = performance.now();
  const q2 = performance.now();
  for (let i = 0; i < 100; i++) db.entity(dog).query({ owner_id: owners[i].id }).count;
  const q3 = performance.now();
  const target = db.entity(dog).query({ owner_id: owners[0].id }).first!;
  const u0 = performance.now();
  for (let i = 0; i < 100; i++) target.update({ name: "x" + i });
  const u1 = performance.now();
  const r = { N, createUsPerRow: +((t1 - t0) * 1000 / N).toFixed(2), heapBytesPerRow: Math.round((m1 - m0) / N), firstIndexedQueryMs: +(q1 - q0).toFixed(1), queries100Ms: +(q3 - q2).toFixed(1), update100Ms: +((u1 - u0)).toFixed(2), count: c };
  console.log(JSON.stringify(r));
  results.push(r);
  try { db.destroy(); } catch {}
}
process.exit(0);
