import pg from "pg";
import { afterEach, expect, it } from "vitest";
import { defineModelRules, definePermissions } from "@clientdb/server";
import { testEngine } from "@clientdb/server/testing";
import { model, schema, t } from "@clientdb/schema";
import { describePg, PG_URL } from "./pg";

const user = model("user", { id: t.id(), name: t.string() });
const note = model("note", { id: t.id(), authorId: t.uuid(), title: t.string(), updatedAt: t.timestamp().updatedAt() });
const notesSchema = schema({ user, note }, (relations) => [relations.belongsTo(note, "authorId", user, { as: "author", inverse: "notes" })]);

const notesPermissions = definePermissions(notesSchema, [
  defineModelRules(notesSchema, "user", {
    read: (row, $) => {
      return row.id.is($.viewer.id);
    },
  }),
  defineModelRules(notesSchema, "note", {
    read: (row, $) => {
      return row.authorId.is($.viewer.id);
    },
    create: { when: (_row, $) => $.authenticated, enforce: ($) => ({ authorId: $.viewer.id }) },
    // `updatedAt` isn't listed: stamping it is never a field-permission question.
    update: {
      when: (row, $) => {
        return row.authorId.is($.viewer.id);
      },
      fields: ["title"],
    },
  }),
]);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freshDatabase(): Promise<string> {
  const name = `clientdb_ua_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  cleanups.push(async () => {
    const cleanup = new pg.Client({ connectionString: PG_URL });
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await cleanup.end();
  });
  const url = new URL(PG_URL!);
  url.pathname = `/${name}`;
  return url.toString();
}

describePg("updatedAt fields", () => {
  it("are stamped by the client on its updates and by the server on its own writes, on engine-owned tables", async () => {
    const testing = await testEngine({ schema: notesSchema, permissions: notesPermissions, database: await freshDatabase() });
    cleanups.push(() => testing.close());
    const alice = await testing.system.user.create({ name: "Alice" });
    const client = await testing.connect(alice.id);

    const created = client.db.note.create({ authorId: alice.id, title: "Draft" });
    const createdAt = created.updatedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));

    // The client stamps at once, and the server keeps the value the client sent.
    await created.update({ title: "Renamed" }).confirmed;
    expect(created.updatedAt).toBeGreaterThan(createdAt);
    const clientStamp = created.updatedAt;
    await testing.settled();
    expect(created.updatedAt).toBe(clientStamp);

    // Writing a value the row already has is no change: no stamp.
    expect(created.update({ title: "Renamed" }).id).toBeTruthy();
    expect(created.updatedAt).toBe(clientStamp);

    // A write made on the server doesn't set it: the server stamps it, and the client receives it.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await testing.system.note.update(created.id, { title: "From the server" });
    expect(created.title).toBe("From the server");
    expect(created.updatedAt).toBeGreaterThan(clientStamp);
  });
});
