import pg from "pg";
import { createDatabaseClient } from "@clientdb/client";
import { createSchema, declareClaim, generateId, model, t } from "@clientdb/schema";
import { createEngine, createFetchHandler, defineModelRules, definePermissions } from "@clientdb/server";

/**
 * What a lazy staff client downloads while the database churns (`yarn bench:lazy`). A staff session reads every row
 * through a claim, so without interest-scoped delivery every change in the database reaches its pulls. Measures the
 * bytes of one pull after `WRITES` writes to customers the client never loaded, and to one it holds, and the size of
 * the pull request itself as the client holds more rows: the pull right after loading (it sends the new addresses)
 * and the next one (the interest by hash). Requires CLIENTDB_TEST_PG.
 */
const PG_URL = process.env.CLIENTDB_TEST_PG;
if (!PG_URL) throw new Error("Set CLIENTDB_TEST_PG");
const WRITES = Number(process.env.WRITES ?? 300);
const CUSTOMERS = Number(process.env.CUSTOMERS ?? 2_000);
/** `INTEREST=0`: the client's pulls carry no interest, as before interest-scoped delivery (0.5.0). */
const INTEREST = process.env.INTEREST !== "0";

const staffClaim = declareClaim("staff");
const user = model({ email: t.string().unique(), name: t.string() });
const subscription = model({
  customer: t.belongsTo("user", { inverse: "subscriptions", eager: true }),
  plan: t.enum(["pro", "team"]),
  seats: t.number().default(1),
});
const payment = model({
  subscription: t.belongsTo("subscription", { inverse: "payments", eager: true }),
  amount: t.decimal(),
  note: t.string(),
});
const schema = createSchema({ user, subscription, payment });
const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", { read: (row, $) => $.or(row.id.is($.viewer.id), $.claim(staffClaim)) }),
  defineModelRules(schema, "subscription", { read: (row, $) => $.or(row.customerId.is($.viewer.id), $.claim(staffClaim)) }),
  defineModelRules(schema, "payment", { read: (row, $) => $.canRead(row.subscription) }),
]);

async function main() {
  const name = `clientdb_bench_lazy_${Date.now()}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(PG_URL!);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 10 });
  const engine = createEngine({ schema, permissions, database: pool });
  const staffId = generateId();
  const results: Record<string, unknown> = { interest: INTEREST, writes: WRITES, customers: CUSTOMERS };
  try {
    await engine.migrate();
    const customers: { user: string; subscription: string }[] = [];
    for (let start = 0; start < CUSTOMERS; start += 250) {
      const operations = [];
      for (let i = start; i < Math.min(CUSTOMERS, start + 250); i++) {
        const userId = generateId();
        const subscriptionId = generateId();
        customers.push({ user: userId, subscription: subscriptionId });
        operations.push(
          { type: "create" as const, model: "user", id: userId, data: { id: userId, email: `customer${i}@example.com`, name: `Customer ${i}` } },
          { type: "create" as const, model: "subscription", id: subscriptionId, data: { id: subscriptionId, customerId: userId, plan: "pro", seats: 1 } },
        );
        for (let p = 0; p < 3; p++) {
          const paymentId = generateId();
          operations.push({ type: "create" as const, model: "payment", id: paymentId, data: { id: paymentId, subscriptionId, amount: "12.00", note: `Payment ${p}` } });
        }
      }
      await engine.systemWrite(operations);
    }
    await engine.systemWrite([{ type: "create", model: "user", id: staffId, data: { id: staffId, email: "staff@example.com", name: "Staff" } }]);

    const handler = createFetchHandler(engine, { session: async () => ({ viewer: staffId, claims: [staffClaim(true)] }), readOnly: true });
    const traffic = { requests: 0, sent: 0, received: 0 };
    const fetch: typeof globalThis.fetch = async (input, init) => {
      let body = typeof init?.body === "string" ? init.body : "";
      if (!INTEREST && body.includes('"interest')) {
        const { interest: _interest, interestHash: _hash, interestChange: _change, ...rest } = JSON.parse(body) as Record<string, unknown>;
        body = JSON.stringify(rest);
        init = { ...init, body };
      }
      const response = await handler(new Request(String(input), init));
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (String(input).includes("/pull")) {
        traffic.requests++;
        traffic.sent += Buffer.byteLength(body);
        traffic.received += bytes.byteLength;
      }
      return new Response(bytes, { status: response.status, headers: response.headers });
    };
    const db = createDatabaseClient({ schema, url: "http://bench.local/api/sync", fetch, load: "lazy", readOnly: true, syncIntervalMs: false, syncOnFocus: false });
    await db.$ready();

    const pull = async () => {
      const before = { ...traffic };
      await db.$sync();
      return { requestBytes: traffic.sent - before.sent, responseBytes: traffic.received - before.received };
    };
    /** `WRITES` writes, each to the subscription of the next customer in `targets` (round robin). */
    const churn = async (targets: readonly { subscription: string }[]) => {
      for (let i = 0; i < WRITES; i++) await engine.systemWrite([{ type: "update", model: "subscription", id: targets[i % targets.length]!.subscription, data: { seats: 2 + i } }]);
    };

    const loaded = customers[0]!;
    const untouched = customers.slice(CUSTOMERS - WRITES);
    await db.user.where({ id: loaded.user }).preload();
    await db.subscription.where({ customerId: loaded.user }).preload();
    await pull();
    results.heldRows = db.$view.replica.rowCount;

    await churn(untouched);
    results.unloadedCustomers = { ...(await pull()), keptRows: untouched.filter((customer) => db.$view.replica.tables.subscription!.rows.has(customer.subscription)).length };

    await churn([loaded]);
    const heldPull = await pull();
    results.loadedCustomer = { ...heldPull, seats: db.subscription.get(loaded.subscription)?.seats };

    results.idlePull = await pull();

    const sizes: Record<string, { afterLoading: number; idle: number }> = {};
    for (const target of [100, 1_000, 10_000]) {
      const step = Math.max(0, Math.ceil((target - db.$view.replica.rowCount) / 5));
      const batch = customers.slice(2, 2 + step);
      if (batch.length) await Promise.all(batch.map((customer) => db.subscription.where({ customerId: customer.user }).preload()));
      const afterLoading = (await pull()).requestBytes;
      sizes[String(db.$view.replica.rowCount)] = { afterLoading, idle: (await pull()).requestBytes };
    }
    results.requestBytesByHeldRows = sizes;
    db.$close();
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await engine.close();
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
}

await main();
