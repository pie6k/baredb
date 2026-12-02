import { afterEach, expect, it } from "vitest";
import { generateId, model, schema, t } from "@clientdb/schema";
import { connectClient, defineModelRules, definePermissions } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model("user", { id: t.id(), name: t.string() });
const todo = model("todo", { id: t.id(), authorId: t.uuid(), title: t.string(), status: t.enum(["open", "done"]) });
const todoSchema = schema({ user, todo }, (relations) => [relations.belongsTo(todo, "authorId", user, { as: "author", inverse: "todos" })]);

const permissions = definePermissions(todoSchema, [
  defineModelRules(todoSchema, "user", { read: (_user, $) => $.authenticated }),
  defineModelRules(todoSchema, "todo", {
    read: (todo, $) => todo.authorId.is($.viewer.id),
    create: { when: (_todo, $) => $.authenticated, enforce: ($) => ({ authorId: $.viewer.id, status: "open" }) },
    update: { when: (_todo, $) => $.authenticated },
  }),
]);

const tenant = "acme";
const ids = { alice: generateId(), bob: generateId() };

describePg("enforce: fields must equal the enforced value", () => {
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await close?.();
    close = null;
  });

  async function boot() {
    const environment = await freshEngine(todoSchema, permissions);
    close = environment.close;
    await environment.engine.systemWrite(
      [
        { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
        { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
      ],
      { tenant },
    );
    await environment.engine.idle();
    const alice = await connectClient(environment.engine, { schema: todoSchema, tenant, viewer: ids.alice });
    return { engine: environment.engine, alice };
  }

  it("accepts a create whose fields hold the enforced values, as the client sent them", async () => {
    const { alice } = await boot();
    const id = generateId();
    await alice.db.$transaction(() => void alice.db.todo.create({ id, authorId: ids.alice, title: "Write docs", status: "open" })).confirmed;
    expect(alice.db.todo.get(id)!.authorId).toBe(ids.alice);
  });

  it("rejects a create with another value and names the field, without changing it", async () => {
    const { alice } = await boot();
    const forged = alice.db.$transaction(() => void alice.db.todo.create({ authorId: ids.bob, title: "Forged", status: "open" }));
    await expect(forged.confirmed).rejects.toMatchObject({ rejection: { code: "Forbidden", message: expect.stringContaining("todo.authorId must equal the viewer's id") } });
    const done = alice.db.$transaction(() => void alice.db.todo.create({ authorId: ids.alice, title: "Already done", status: "done" }));
    await expect(done.confirmed).rejects.toMatchObject({ rejection: { code: "Forbidden", message: expect.stringContaining('todo.status must equal "open"') } });
  });

  it("checks updates that change an enforced field, and leaves other updates alone", async () => {
    const { alice } = await boot();
    const id = generateId();
    await alice.db.$transaction(() => void alice.db.todo.create({ id, authorId: ids.alice, title: "Mine", status: "open" })).confirmed;
    await alice.db.todo.get(id)!.update({ title: "Still mine" }).confirmed;
    const handOver = alice.db.todo.get(id)!.update({ authorId: ids.bob });
    await expect(handOver.confirmed).rejects.toMatchObject({ rejection: { code: "Forbidden", message: expect.stringContaining("todo.authorId must equal") } });
  });
});
