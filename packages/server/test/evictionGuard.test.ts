import * as mobx from "mobx";
import { afterEach, expect, it } from "vitest";
import { signals, type Reactivity } from "@clientdb/client";
import { mobxReactivity } from "@clientdb/mobx";
import { connectClient } from "@clientdb/server";
import { staffClaim, framecastPermissions, framecastSchema, seedFramecast } from "./framecast";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(condition: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const backends: [string, Reactivity][] = [
  ["signals", signals],
  ["mobx", mobxReactivity(mobx)],
];

/** Sam (staff) on the admin app: lazy, keeping at most `maxRows` rows. */
async function adminApp(reactivity: Reactivity, maxRows: number) {
  const env = await freshEngine(framecastSchema, framecastPermissions);
  cleanups.push(env.close);
  const ids = await seedFramecast(env.engine);
  const engine = env.engine;
  const { db } = await connectClient(env.engine, { viewer: ids.sam, claims: [staffClaim(true)], load: "lazy", eviction: { maxRows }, reactivity });
  const onDevice = (model: string, id: string) => db.$view.replica.tables[model]!.rows.has(id);
  /** Unobserved reads elsewhere in the app that bring more rows than `maxRows` allows. */
  const browseOtherCustomers = async () => {
    for (const id of [ids.ada, ids.max]) {
      await db.user.where({ id }).preload();
      await db.subscription.where({ customerId: id }).preload();
    }
    for (const id of [ids.adaPlan, ids.studioPlan]) await db.payment.where({ subscriptionId: id }).preload();
    await db.team.where({}).preload();
  };
  return { db, ids, engine, onDevice, browseOtherCustomers };
}

describePg.each(backends)("eviction guard (%s)", (_name, reactivity) => {
  it("keeps what a customer page observes, including rows that arrived only through the eager cascade", async () => {
    const { db, ids, onDevice, browseOtherCustomers } = await adminApp(reactivity, 6);
    const page: string[] = [];
    cleanups.push(
      db.$effect(() => {
        const customer = db.user.where({ email: "olga@studio.test" }).first;
        if (!customer) return void page.push("loading");
        const subscriptions = customer.subscriptions.all.map((subscription) => {
          const licenses = subscription.licenses.all.map((license) => `${license.key}: ${license.devices.all.map((device) => device.name).join(", ")}`);
          return `${subscription.plan} [${licenses.join("; ")}]`;
        });
        page.push(`${customer.name}: ${subscriptions.join(" | ")}`);
      }),
    );
    const shown = "Olga: pro [KEY-OLGA: Olga's laptop]";
    await until(() => page.at(-1) === shown);

    await browseOtherCustomers();
    expect(db.$view.replica.rowCount).toBeGreaterThan(0);
    expect([onDevice("user", ids.olga), onDevice("subscription", ids.personal), onDevice("license", ids.olgaSeat), onDevice("device", ids.olgaLaptop)]).toEqual([true, true, true, true]);
    expect(page.at(-1)).toBe(shown);
  });

  it("evicts a customer page's rows once it is closed", async () => {
    const { db, ids, onDevice, browseOtherCustomers } = await adminApp(reactivity, 6);
    const customer = db.user.where({ email: "olga@studio.test" });
    const stop = db.$effect(() => void customer.first?.subscriptions.all.map((subscription) => subscription.licenses.all.map((license) => license.devices.all.length)));
    await until(() => customer.status === "complete");
    stop();
    await browseOtherCustomers();
    expect([onDevice("user", ids.olga), onDevice("device", ids.olgaLaptop)]).toEqual([false, false]);
  });

  it("keeps a row a component observes only through its fields", async () => {
    const { db, ids, onDevice, browseOtherCustomers } = await adminApp(reactivity, 6);
    await db.license.where({ subscriptionId: ids.personal }).preload();
    const seat = db.license.get(ids.olgaSeat)!;
    const shown: string[] = [];
    cleanups.push(db.$effect(() => void shown.push(`${seat.key} (${seat.isArchived ? "archived" : "active"})`)));

    await browseOtherCustomers();
    expect(onDevice("license", ids.olgaSeat)).toBe(true);
    expect(seat.isDeleted).toBe(false);
    expect(shown).toEqual(["KEY-OLGA (active)"]);
  });

  it("keeps the rows an observed collection shows while the rest of it loads, whichever load brought them", async () => {
    const { db, ids, engine, onDevice, browseOtherCustomers } = await adminApp(reactivity, 6);
    await db.payment.where({ subscriptionId: ids.personal }).preload();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const partialMany = engine.partialMany.bind(engine);
    engine.partialMany = async (session, loads, options) => {
      const result = await partialMany(session, loads, options);
      if (loads.some((load) => load.model === "payment" && load.field === null)) await held;
      return result;
    };
    // Paid payments across every subscription: the view shows the ones on the device while the rest load.
    const paid = db.payment.where({ status: "paid" });
    const shown: number[] = [];
    cleanups.push(db.$effect(() => void shown.push(paid.all.length)));
    await until(() => paid.status === "loading");
    expect(shown.at(-1)).toBe(2);

    await browseOtherCustomers();
    expect(onDevice("payment", ids.personalJanuary) && onDevice("payment", ids.personalFebruary)).toBe(true);
    expect(Math.min(...shown)).toBe(2);
    release();
    await until(() => paid.status === "complete");
    expect(shown.at(-1)).toBe(5);
  });

  it("evicts what nothing observes any more", async () => {
    const { db, ids, onDevice, browseOtherCustomers } = await adminApp(reactivity, 6);
    await db.license.where({ subscriptionId: ids.personal }).preload();
    const seat = db.license.get(ids.olgaSeat)!;
    const stop = db.$effect(() => void seat.key);
    stop();
    await browseOtherCustomers();
    expect(onDevice("license", ids.olgaSeat)).toBe(false);
  });
});
