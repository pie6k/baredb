import { compareFieldValues, rowMatcher, type LoadKey, type LoadResult, type QueryRequest, type QueryResult, type SyncAction } from "@clientdb/core";
import { createSchema, model, t, type ModelMeta } from "@clientdb/schema";

const customer = model({ name: t.string(), email: t.string().unique() });
const order = model({ customer: t.belongsTo("customer", { inverse: "orders", eager: true }), total: t.number() });
const tag = model({ label: t.string() }, { load: "eager" });
export const shopSchema = createSchema({ customer, order, tag });
const metaOf = (model: string) => (shopSchema.meta as Readonly<Partial<Record<string, ModelMeta>>>)[model]!;

/** Every answer is read at stamp 1, with no access plan. */
const readAt = { stamp: 1, tokens: [], planHash: "" };

type ServerRow = { readonly id: string } & { readonly [field: string]: unknown };

/** An in-memory server for lazy loads (with the eager-relation cascade) and server queries. */
export function fakeServer() {
  const tables: { [model: string]: ServerRow[] } = { customer: [], order: [], tag: [] };
  const queries: QueryRequest[] = [];
  const loads: LoadKey[][] = [];
  let failing = false;
  let gate: Promise<void> | null = null;

  const upsert = (model: string, record: ServerRow): SyncAction => {
    return { type: "upsert", model, id: record.id, stamp: 1, row: metaOf(model).fieldNames.map((field) => record[field] ?? null) };
  };
  const withOrders = (customers: readonly ServerRow[]) => {
    const actions: SyncAction[] = [];
    const covered: LoadKey[] = [];
    for (const row of customers) {
      actions.push(upsert("customer", row));
      for (const child of tables.order!.filter((item) => item.customerId === row.id)) actions.push(upsert("order", child));
      covered.push({ model: "order", field: "customerId", key: row.id });
    }
    return { actions, covered };
  };
  const answer = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (gate) await gate;
    if (failing) throw new Error("offline");
  };

  return {
    tables,
    queries,
    loads,
    add(model: string, ...records: ServerRow[]) {
      tables[model]!.push(...records);
    },
    fail(next: boolean) {
      failing = next;
    },
    /** Holds answers until the returned function is called. */
    hold() {
      let release!: () => void;
      gate = new Promise((resolve) => (release = resolve));
      return () => {
        gate = null;
        release();
      };
    },
    async loader(requested: readonly LoadKey[]): Promise<LoadResult> {
      loads.push([...requested]);
      await answer();
      const actions: SyncAction[] = [];
      const covered: LoadKey[] = [];
      for (const load of requested) {
        if (load.model === "customer") {
          const result = withOrders(tables.customer!.filter((row) => load.field === null || row[load.field] === load.key));
          actions.push(...result.actions);
          covered.push(...result.covered);
        } else {
          for (const row of tables[load.model]!.filter((item) => load.field === null || item[load.field] === load.key)) actions.push(upsert(load.model, row));
        }
      }
      return { actions, covered, ...readAt };
    },
    async query(request: QueryRequest): Promise<QueryResult> {
      queries.push(request);
      await answer();
      const meta = metaOf(request.model);
      const matches = rowMatcher(meta, request.where);
      const field = request.orderBy ? request.orderBy[0] : "id";
      const kind = meta.fields[field]!.kind;
      const compare = (left: { value: unknown; id: string }, right: { value: unknown; id: string }) => {
        const order = compareFieldValues(kind, left.value, right.value);
        if (order !== 0 && request.orderBy) return request.orderBy[1] === "desc" ? -order : order;
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
      };
      const position = (row: ServerRow) => ({ value: row[field] ?? null, id: row.id });
      const sorted = tables[request.model]!.filter((row) => matches(meta.fieldNames.map((name) => row[name] ?? null))).sort((left, right) => compare(position(left), position(right)));
      const after = request.after;
      const rest = after ? sorted.filter((row) => compare(position(row), { value: after.value, id: after.id }) > 0) : sorted;
      const page = rest.slice(0, request.limit);
      const last = page[page.length - 1];
      const result = request.model === "customer" ? withOrders(page) : { actions: page.map((row) => upsert(request.model, row)), covered: [] };
      return {
        actions: result.actions,
        covered: [...result.covered, ...page.map((row) => ({ model: request.model, field: "id", key: row.id }))],
        ids: page.map((row) => row.id),
        cursor: rest.length > request.limit && last ? { value: request.orderBy ? (last[field] ?? null) : last.id, id: last.id } : null,
        ...readAt,
      };
    },
  };
}
