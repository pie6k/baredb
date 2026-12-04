import * as mobx from "mobx";
import { afterEach, describe, expect, it } from "vitest";
import { signals, type Reactivity } from "@clientdb/client";
import { mobxReactivity } from "@clientdb/mobx";
import { connectClient, type SyncEngine } from "@clientdb/server";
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

const settle = async (engine: SyncEngine) => {
  await engine.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
};

async function framecast() {
  const env = await freshEngine(framecastSchema, framecastPermissions);
  cleanups.push(env.close);
  const ids = await seedFramecast(env.engine);
  const setRole = async (membership: string, role: "owner" | "admin" | "member") => {
    await env.engine.systemWrite([{ type: "update", model: "teamMember", id: membership, data: { role } }]);
    await settle(env.engine);
  };
  return { engine: env.engine, ids, setRole };
}

const backends: [string, Reactivity][] = [
  ["signals", signals],
  ["mobx", mobxReactivity(mobx)],
];

describePg.each(backends)("access changes (%s)", (_name, reactivity) => {
  it("an observed lazy collection that only reads .all settles as complete after the viewer loses a group", async () => {
    const { engine, ids, setRole } = await framecast();
    const { db } = await connectClient(engine, { viewer: ids.olga, load: "lazy", reactivity });
    await db.subscription.where({ id: ids.personal }).preload();
    await db.subscription.where({ id: ids.studioPlan }).preload();
    await db.team.where({ id: ids.studio }).preload();
    const personalPayments = db.subscription.get(ids.personal)!.payments;
    const members = db.team.get(ids.studio)!.members;
    const studioPayments = db.subscription.get(ids.studioPlan)!.payments;
    // Three mounted components, each observing one collection.
    const billingHistory: string[][] = [];
    const teamPage: number[] = [];
    const studioBilling: number[] = [];
    cleanups.push(db.$effect(() => void billingHistory.push(personalPayments.all.map((payment) => payment.amount))));
    cleanups.push(db.$effect(() => void teamPage.push(members.all.length)));
    cleanups.push(db.$effect(() => void studioBilling.push(studioPayments.all.length)));
    await until(() => billingHistory.at(-1)?.length === 2 && teamPage.at(-1) === 2 && studioBilling.at(-1) === 2);
    expect([personalPayments.status, members.status, studioPayments.status]).toEqual(["complete", "complete", "complete"]);
    const loads = db.$view.replica.tables.payment!.rows.size;
    expect(loads).toBe(4);

    // Olga steps down from owner to member: she loses the team subscription (billing), not the team.
    await setRole(ids.olgaInStudio, "member");
    await until(() => studioBilling.at(-1) === 0);
    expect(db.$view.replica.tables.payment!.rows.has(ids.studioJanuary)).toBe(false);
    // The collections she still reads settle by themselves: complete again, with the rows she may still read.
    await until(() => personalPayments.status === "complete" && members.status === "complete");
    expect(billingHistory.at(-1)).toEqual(["12.00", "12.00"]);
    expect(teamPage.at(-1)).toBe(2);
  });

  it("rows a gained group makes readable appear in observed lazy reads without another read", async () => {
    const { engine, ids, setRole } = await framecast();
    await setRole(ids.olgaInStudio, "member");
    const { db } = await connectClient(engine, { viewer: ids.olga, load: "lazy", reactivity });
    const studioPayments = db.payment.where({ subscriptionId: ids.studioPlan });
    const studioPlan: boolean[] = [];
    const payments: number[] = [];
    cleanups.push(db.$effect(() => void payments.push(studioPayments.all.length)));
    cleanups.push(db.$effect(() => void studioPlan.push(db.subscription.get(ids.studioPlan) !== undefined)));
    await until(() => studioPayments.status === "complete" && db.$view.coverageStatus("subscription", "id", ids.studioPlan) === "complete");
    expect(payments.at(-1)).toBe(0);
    expect(studioPlan.at(-1)).toBe(false);

    await setRole(ids.olgaInStudio, "admin");
    await until(() => payments.at(-1) === 2 && studioPlan.at(-1) === true);
    expect(studioPayments.status).toBe("complete");
  });

  it("an observed server query reads not complete after the $.claim(staffClaim) claim is lost, refetches, and keeps only rows still readable; a regained claim brings the rest back", async () => {
    const { engine, ids } = await framecast();
    const client = await connectClient(engine, { viewer: ids.sam, claims: [staffClaim(true)], load: "lazy", reactivity });
    const { db } = client;
    const search = db.user.query({ where: { email: { contains: "." } }, orderBy: ["email", "asc"], limit: 10 });
    const seen: string[][] = [];
    const stop = db.$effect(() => {
      seen.push(search.all.map((user) => user.name));
    });
    cleanups.push(stop);
    await until(() => search.status === "complete");
    expect(seen.at(-1)).toEqual(["Ada", "Max", "Olga", "Sam"]);

    const statuses: string[] = [];
    const watch = db.$effect(() => {
      statuses.push(search.status);
    });
    cleanups.push(watch);
    await client.setSession({ claims: [] });
    await until(() => search.status === "complete" && statuses.includes("partial"));
    // Sam is in no team: without the claim only Sam's own row is readable.
    expect(seen.at(-1)).toEqual(["Sam"]);
    expect(db.$view.replica.tables.user!.rows.has(ids.ada)).toBe(false);

    await client.setSession({ claims: [staffClaim(true)] });
    // Rows can return through the token gain's revalidation before the query's own refetch settles.
    await until(() => seen.at(-1)?.length === 4 && search.status === "complete");
    expect(seen.at(-1)).toEqual(["Ada", "Max", "Olga", "Sam"]);
  });

  it("a query page or load in flight while the claim is lost is asked again: rows only the claim allowed never land", async () => {
    const { engine, ids } = await framecast();
    const client = await connectClient(engine, { viewer: ids.sam, claims: [staffClaim(true)], load: "lazy", reactivity });
    const { db } = client;
    // Answers computed for the staff session are held until the claim is gone.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const answered: string[] = [];
    const hold = <A extends unknown[], R>(answer: (...args: A) => Promise<R>, name: string) => {
      return async (...args: A) => {
        const result = await answer(...args);
        answered.push(name);
        await held;
        return result;
      };
    };
    engine.query = hold(engine.query.bind(engine), "query");
    engine.partialMany = hold(engine.partialMany.bind(engine), "load");
    const search = db.user.query({ where: { email: { contains: "." } }, orderBy: ["email", "asc"], limit: 10 });
    const asking = search.preload();
    const opening = db.user.where({ email: "ada@lovelace.test" }).preload();
    await until(() => answered.length === 2);
    await client.setSession({ claims: [] });
    release();
    await Promise.all([asking, opening]);
    expect(search.status).toBe("complete");
    expect(search.all.map((user) => user.name)).toEqual(["Sam"]);
    expect(db.user.where({ email: "ada@lovelace.test" }).status).toBe("complete");
    expect(db.$view.replica.tables.user!.rows.has(ids.ada)).toBe(false);
    expect(db.$view.replica.tables.payment!.rows.size).toBe(0);
  });
});

describe("framecast fixture", () => {
  it("is the docs' schema", () => {
    expect(Object.keys(framecastSchema.meta).sort()).toEqual(["device", "license", "payment", "refund", "subscription", "team", "teamMember", "user"]);
  });
});
