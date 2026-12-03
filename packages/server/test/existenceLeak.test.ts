import { afterEach, expect, it } from "vitest";
import type { Operation, TransactionRejection } from "@clientdb/core";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { createSession, defineModelRules, definePermissions, type SyncEngine } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ name: t.string() }, { load: "eager" });
const note = model(
  {
    author: t.belongsTo("user", { inverse: "notes" }),
    body: t.string(),
    shared: t.boolean().default(false),
    pin: t.string().nullable().restricted(),
  },
  { load: "eager", archivable: true },
);
const schema = createSchema({ user, note });

const permissions = definePermissions(schema, [
  defineModelRules(schema, "user", {
    read: (row, $) => {
      return row.id.is($.viewer.id);
    },
  }),
  defineModelRules(schema, "note", {
    read: {
      when: (row, $) => {
        return $.anyOf({ author: row.authorId.is($.viewer.id), shared: $.and($.authenticated, row.shared.is(true)) });
      },
      fields: {
        pin: (row, $) => {
          return $.anyOf({ author: row.authorId.is($.viewer.id) });
        },
      },
    },
    create: {
      when: (row, $) => {
        return $.anyOf({ author: row.authorId.is($.viewer.id) });
      },
    },
    update: {
      when: (row, $) => {
        return $.anyOf({ author: row.authorId.is($.viewer.id) });
      },
      fields: ["body", "pin", "shared"],
    },
    archive: {
      when: (row, $) => {
        return $.anyOf({ author: row.authorId.is($.viewer.id) });
      },
    },
    delete: {
      when: (row, $) => {
        return $.anyOf({ author: row.authorId.is($.viewer.id) });
      },
    },
  }),
]);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function notes() {
  const env = await freshEngine(schema, permissions);
  cleanups.push(env.close);
  const ids = { olga: generateId(), ada: generateId(), adasNote: generateId(), adasArchived: generateId(), olgasNote: generateId(), sharedNote: generateId() };
  await env.engine.systemWrite([
    { type: "create", model: "user", id: ids.olga, data: { id: ids.olga, name: "Olga" } },
    { type: "create", model: "user", id: ids.ada, data: { id: ids.ada, name: "Ada" } },
    { type: "create", model: "note", id: ids.adasNote, data: { id: ids.adasNote, authorId: ids.ada, body: "private", pin: "1234" } },
    { type: "create", model: "note", id: ids.adasArchived, data: { id: ids.adasArchived, authorId: ids.ada, body: "old" } },
    { type: "create", model: "note", id: ids.olgasNote, data: { id: ids.olgasNote, authorId: ids.olga, body: "mine" } },
    { type: "create", model: "note", id: ids.sharedNote, data: { id: ids.sharedNote, authorId: ids.ada, body: "for all", shared: true, pin: "0000" } },
  ]);
  await env.engine.systemWrite([{ type: "archive", model: "note", id: ids.adasArchived, archivedAt: Date.now(), archivedBy: ids.ada }]);
  return { engine: env.engine, ids };
}

let transactions = 0;
/** Olga's rejection of one operation, with the row id it names replaced, so rejections of different ids compare. */
async function refusal(engine: SyncEngine, operation: Operation, id: string, olga: string): Promise<TransactionRejection | "applied"> {
  const clientTransactionId = `tx-${transactions++}`;
  const result = await engine.mutate({ session: createSession(olga), clientId: "olga" }, { clientId: "olga", clientTransactionId, operations: [operation] });
  if (result.ok) return "applied";
  return { ...result.rejection, clientTransactionId: "tx", message: result.rejection.message.replaceAll(id, "<id>") };
}

describePg("a write naming a row the viewer can't read", () => {
  it("is refused exactly like a write naming a row that doesn't exist: update, archive, unarchive, delete", async () => {
    const { engine, ids } = await notes();
    const missing = generateId();
    const cases: { kind: string; hidden: [Operation, string]; absent: [Operation, string] }[] = [
      {
        kind: "update",
        hidden: [{ type: "update", model: "note", id: ids.adasNote, data: { body: "mine now" } }, ids.adasNote],
        absent: [{ type: "update", model: "note", id: missing, data: { body: "mine now" } }, missing],
      },
      {
        kind: "update to the values it holds",
        hidden: [{ type: "update", model: "note", id: ids.adasNote, data: { body: "private" } }, ids.adasNote],
        absent: [{ type: "update", model: "note", id: missing, data: { body: "private" } }, missing],
      },
      {
        kind: "update of a restricted field",
        hidden: [{ type: "update", model: "note", id: ids.adasNote, data: { pin: "0" } }, ids.adasNote],
        absent: [{ type: "update", model: "note", id: missing, data: { pin: "0" } }, missing],
      },
      {
        kind: "archive",
        hidden: [{ type: "archive", model: "note", id: ids.adasNote, archivedAt: Date.now(), archivedBy: null }, ids.adasNote],
        absent: [{ type: "archive", model: "note", id: missing, archivedAt: Date.now(), archivedBy: null }, missing],
      },
      {
        kind: "unarchive",
        hidden: [{ type: "unarchive", model: "note", id: ids.adasArchived }, ids.adasArchived],
        absent: [{ type: "unarchive", model: "note", id: missing }, missing],
      },
      {
        kind: "delete",
        hidden: [{ type: "delete", model: "note", id: ids.adasNote }, ids.adasNote],
        absent: [{ type: "delete", model: "note", id: missing }, missing],
      },
    ];
    for (const { kind, hidden, absent } of cases) {
      const fromHidden = await refusal(engine, hidden[0], hidden[1], ids.olga);
      const fromAbsent = await refusal(engine, absent[0], absent[1], ids.olga);
      expect({ kind, rejection: fromHidden }).toEqual({ kind, rejection: fromAbsent });
      expect({ kind, rejection: fromHidden }).toMatchObject({ kind, rejection: { code: "NotFound", message: "note <id> not found" } });
    }
  });

  it("keeps the detailed refusal for rows the viewer reads", async () => {
    const { engine, ids } = await notes();
    expect(await refusal(engine, { type: "update", model: "note", id: ids.sharedNote, data: { body: "edited" } }, ids.sharedNote, ids.olga)).toMatchObject({
      code: "Forbidden",
      message: "note.update body (author: no)",
    });
    expect(await refusal(engine, { type: "delete", model: "note", id: ids.sharedNote }, ids.sharedNote, ids.olga)).toMatchObject({ code: "Forbidden", message: "note.delete (author: no)" });
  });

  it("refuses a create or restore with a hidden row's id exactly as one with a readable row's, and only once it is otherwise allowed", async () => {
    const { engine, ids } = await notes();
    const olgas = (id: string) => ({ id, authorId: ids.olga, body: "new" });
    const adas = (id: string) => ({ id, authorId: ids.ada, body: "new" });
    const missing = generateId();

    // Not allowed whatever the id: the rule's refusal, which says nothing about the id.
    const forbiddenHidden = await refusal(engine, { type: "create", model: "note", id: ids.adasNote, data: adas(ids.adasNote) }, ids.adasNote, ids.olga);
    const forbiddenAbsent = await refusal(engine, { type: "create", model: "note", id: missing, data: adas(missing) }, missing, ids.olga);
    expect(forbiddenHidden).toEqual(forbiddenAbsent);
    expect(forbiddenHidden).toMatchObject({ code: "Forbidden", message: "note.create (author: no)" });

    // Allowed, but the id is taken: the same Conflict whether Olga reads the row holding it or not.
    const takenHidden = await refusal(engine, { type: "create", model: "note", id: ids.adasNote, data: olgas(ids.adasNote) }, ids.adasNote, ids.olga);
    const takenReadable = await refusal(engine, { type: "create", model: "note", id: ids.olgasNote, data: olgas(ids.olgasNote) }, ids.olgasNote, ids.olga);
    expect(takenHidden).toEqual(takenReadable);
    expect(takenHidden).toMatchObject({ code: "Conflict", message: "note <id> already exists" });

    const restoreHidden = await refusal(engine, { type: "restore", rows: [{ model: "note", data: olgas(ids.adasNote) }] }, ids.adasNote, ids.olga);
    const restoreReadable = await refusal(engine, { type: "restore", rows: [{ model: "note", data: olgas(ids.olgasNote) }] }, ids.olgasNote, ids.olga);
    expect(restoreHidden).toEqual(restoreReadable);
    expect(restoreHidden).toEqual(takenHidden);
    const restoreForbidden = await refusal(engine, { type: "restore", rows: [{ model: "note", data: adas(ids.adasNote) }] }, ids.adasNote, ids.olga);
    expect(restoreForbidden).toEqual(forbiddenHidden);
  });

  it("treats rows the transaction itself wrote as readable", async () => {
    const { engine, ids } = await notes();
    const id = generateId();
    const result = await engine.mutate(
      { session: createSession(ids.olga), clientId: "olga" },
      {
        clientId: "olga",
        clientTransactionId: "own",
        operations: [
          { type: "create", model: "note", id, data: { id, authorId: ids.olga, body: "draft" } },
          { type: "update", model: "note", id, data: { body: "final" } },
          { type: "delete", model: "note", id },
        ],
      },
    );
    expect(result).toEqual({ ok: true });
  });
});
