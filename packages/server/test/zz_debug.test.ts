import { it } from "vitest";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { connectClient, defineModelRules, definePermissions } from "@clientdb/server";
import { freshEngine } from "./pg";

const user = model({ name: t.string() });
const todo = model({ author: t.belongsTo("user", { inverse: "todos" }), title: t.string(), status: t.enum(["open", "done"]) });
const todoSchema = createSchema({ user, todo });
const permissions = definePermissions(todoSchema, [
  defineModelRules(todoSchema, "user", { read: (_user, $) => $.authenticated }),
  defineModelRules(todoSchema, "todo", {
    read: (todo, $) => todo.authorId.is($.viewer.id),
    create: { when: (_todo, $) => $.authenticated },
    update: { when: (_todo, $) => $.authenticated, fields: ["authorId", "title", "status"] },
  }),
]);

it("debug", async () => {
  const env = await freshEngine(todoSchema, permissions);
  const alice = generateId();
  await env.engine.systemWrite([{ type: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } }], { tenant: "acme" });
  await env.engine.idle();
  const client = await connectClient(env.engine, { schema: todoSchema, tenant: "acme", viewer: alice });
  const orig = client.db.$view.receive.bind(client.db.$view);
  client.db.$view.receive = (packet) => { console.log("packet", JSON.stringify(packet).slice(0, 600)); orig(packet); };
  const id = generateId();
  await client.db.$transaction(() => void client.db.todo.create({ id, authorId: alice, title: "Write docs", status: "open" })).confirmed;
  console.log("todo", client.db.todo.get(id)?.title, client.db.$view.replica.tables.todo!.rows.get(id));
  await env.close();
});
