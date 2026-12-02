import { describe, expect, expectTypeOf, it } from "vitest";
import { createDatabaseClient, Model } from "@clientdb/client";
import { model, schema, t } from "@clientdb/schema";

const note = model("note", { id: t.id(), title: t.string() });
const tag = model("tag", { id: t.id(), noteId: t.uuid(), label: t.string() });
const registeredSchema = schema({ note, tag }, (relations) => [relations.belongsTo(tag, "noteId", note, { as: "note", inverse: "tags" })]);

class Note extends Model(registeredSchema, "note") {
  get heading() {
    return this.title.toUpperCase();
  }
}
class Tag extends Model(registeredSchema, "tag") {}

declare module "@clientdb/client" {
  interface Register {
    schema: typeof registeredSchema;
    models: { note: Note };
  }
}

describe("Register", () => {
  it("makes relations return the registered classes, and must list the same classes as models", () => {
    const db = createDatabaseClient({ schema: registeredSchema, network: false, models: { note: Note } });
    const created = db.note.create({ title: "hello" });
    const tagged = db.tag.create({ noteId: created.id, label: "x" });
    expect(tagged.note.heading).toBe("HELLO");
    expectTypeOf(tagged.note).toEqualTypeOf<Note>();

    // @ts-expect-error Register lists note, but models doesn't: relations would claim Note while rows are plain entities
    createDatabaseClient({ schema: registeredSchema, network: false });
    // @ts-expect-error models lists tag, but Register doesn't: relations would return plain entities while db.tag returns Tag
    createDatabaseClient({ schema: registeredSchema, network: false, models: { note: Note, tag: Tag } });
  });
});
