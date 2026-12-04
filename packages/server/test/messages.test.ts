import { afterEach, describe, expect, it } from "vitest";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { createSession, defineMessages, defineModelRules, definePermissions, defineRule, TransactionRejected, type Writes } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ name: t.string() }, { load: "eager" });
const team = model({ name: t.string(), slug: t.string().unique() }, { load: "eager" });
const membership = model({ team: t.belongsTo("team", { inverse: "memberships" }), user: t.belongsTo("user", { inverse: "memberships" }), role: t.enum(["member", "admin"]) }, { load: "eager" });
const tag = model(
  { team: t.belongsTo("team", { inverse: "tags" }), name: t.string(), nameKey: t.string(), color: t.string() },
  { load: "eager", unique: [["teamId", "nameKey"]] },
);
const schema = createSchema({ user, team, membership, tag });

const memberOf = defineRule(schema, "team", (row, { viewer }) => row.memberships.some((each) => each.userId.is(viewer.id)), { name: "team.member" });
const adminOf = defineRule(schema, "team", (row, { and, viewer }) => row.memberships.some((each) => and(each.userId.is(viewer.id), each.role.is("admin"))), { name: "team.admin" });
const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", { read: (row, { viewer }) => row.id.is(viewer.id) }),
  defineModelRules(schema, "team", { read: (row) => memberOf(row) }),
  defineModelRules(schema, "membership", { read: (row) => memberOf(row.team) }),
  defineModelRules(schema, "tag", {
    read: (row) => memberOf(row.team),
    create: { when: (row) => memberOf(row.team) },
    update: { when: (row) => adminOf(row.team), fields: ["name", "nameKey", "color"] },
    validate: ({ after }) => (after && after.color === "" ? "Pick a color for the tag." : null),
  }),
]);

const messages = defineMessages(schema, {
  conflict: { tag: { "teamId,nameKey": "Your team already has a tag with this name." } },
  forbidden: { tag: { update: "Only admins can rename tags." } },
  fallback: { Forbidden: "You don't have permission to do that.", NotFound: "This was deleted in the meantime." },
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("defineMessages", () => {
  it("is typed against the schema's models, unique keys and operations, and checks them at startup", () => {
    // @ts-expect-error "teamId,name" isn't a unique key of tag
    expect(() => defineMessages(schema, { conflict: { tag: { "teamId,name": "…" } } })).toThrow('defineMessages: conflict.tag: "teamId,name" isn\'t a unique key of tag (unique keys: "teamId,nameKey")');
    // @ts-expect-error "rename" isn't an operation
    expect(() => defineMessages(schema, { forbidden: { tag: { rename: "…" } } })).toThrow('forbidden.tag: "rename" isn\'t an operation');
    // @ts-expect-error "tags" isn't a model
    expect(() => defineMessages(schema, { conflict: { tags: { name: "…" } } })).toThrow('conflict.tags: "tags" isn\'t a model clients write');
    // A single unique field is a key too.
    expect(defineMessages(schema, { conflict: { team: { slug: "That address is taken." } } }).conflict?.team?.slug).toBe("That address is taken.");
  });
});

describePg("refusals in the app's words", () => {
  async function setup() {
    const env = await freshEngine(schema, permissions, {
      messages,
      async beforeCommit(writes: Writes<typeof schema>) {
        for (const { after } of writes.of("tag")) if (after?.name === "Reserved") throw new TransactionRejected("Validation", "That name is reserved.");
      },
    });
    cleanups.push(env.close);
    const ids = { alice: generateId(), bob: generateId(), team: generateId() };
    await env.engine.systemWrite([
      { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
      { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
      { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "Acme", slug: "acme" } },
      { type: "create", model: "membership", id: generateId(), data: { teamId: ids.team, userId: ids.alice, role: "admin" } },
      { type: "create", model: "membership", id: generateId(), data: { teamId: ids.team, userId: ids.bob, role: "member" } },
    ]);
    const write = (viewer: string, operations: never[]) => env.engine.mutate({ session: createSession(viewer), clientId: viewer }, { clientId: viewer, clientTransactionId: generateId(), operations });
    const createTag = (viewer: string, name: string, color = "red") => {
      const id = generateId();
      return { id, result: write(viewer, [{ type: "create", model: "tag", id, data: { id, teamId: ids.team, name, nameKey: name.toLowerCase(), color } }] as never[]) };
    };
    return { env, ids, write, createTag };
  }

  it("words a duplicate by the unique key the database refused, whatever the index is called", async () => {
    const { createTag, ids } = await setup();
    expect(await createTag(ids.alice, "Invoices").result).toEqual({ ok: true });
    // Two teammates create the same tag: the database's unique index refuses the second, and the key is found in the catalog.
    expect(await createTag(ids.bob, "invoices").result).toMatchObject({ ok: false, rejection: { code: "Conflict", message: "Your team already has a tag with this name." } });
    const [first, second] = await Promise.all([createTag(ids.alice, "Receipts").result, createTag(ids.bob, "receipts").result]);
    expect([first, second].filter((result) => result.ok)).toHaveLength(1);
    expect([first, second].find((result) => !result.ok)).toMatchObject({ rejection: { code: "Conflict", message: "Your team already has a tag with this name." } });
  });

  it("words a rule's refusal by operation, then by code, and sends validate's and TransactionRejected's messages as they are", async () => {
    const { createTag, write, ids } = await setup();
    const design = createTag(ids.alice, "Design");
    expect(await design.result).toEqual({ ok: true });
    const id = design.id;
    expect(await write(ids.bob, [{ type: "update", model: "tag", id, data: { name: "Branding" } }] as never[])).toMatchObject({ ok: false, rejection: { code: "Forbidden", message: "Only admins can rename tags." } });
    expect(await write(ids.bob, [{ type: "delete", model: "tag", id }] as never[])).toMatchObject({ ok: false, rejection: { code: "Forbidden", message: "You don't have permission to do that." } });
    expect(await write(ids.bob, [{ type: "update", model: "tag", id: "gone", data: { name: "x" } }] as never[])).toMatchObject({ ok: false, rejection: { code: "NotFound", message: "This was deleted in the meantime." } });
    expect(await createTag(ids.alice, "Plain", "").result).toMatchObject({ ok: false, rejection: { code: "Validation", message: "Pick a color for the tag." } });
    expect(await createTag(ids.alice, "Reserved").result).toMatchObject({ ok: false, rejection: { code: "Validation", message: "That name is reserved." } });
  });
});
