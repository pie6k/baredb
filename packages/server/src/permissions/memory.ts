import type { DataAccess, RowObject } from "./interpret";

/** In-memory tables implementing `DataAccess`; used by the reference oracle and compiler tests. */
export class MemoryData implements DataAccess {
  readonly tables = new Map<string, Map<string, RowObject>>();

  table(model: string): Map<string, RowObject> {
    let table = this.tables.get(model);
    if (!table) this.tables.set(model, (table = new Map()));
    return table;
  }

  put(model: string, row: RowObject) {
    this.table(model).set(row.id as string, row);
    return row;
  }

  remove(model: string, id: string) {
    this.table(model).delete(id);
  }

  get(model: string, id: string): RowObject | null {
    return this.table(model).get(id) ?? null;
  }

  find(model: string, field: string, value: unknown): RowObject[] {
    const out: RowObject[] = [];
    for (const row of this.table(model).values()) if (Object.is(row[field], value)) out.push(row);
    return out;
  }

  all(model: string): RowObject[] {
    return [...this.table(model).values()];
  }
}
