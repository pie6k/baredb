import type { AnySchema, ForwardRelations, InverseRelations, ModelNames, Row } from "@clientdb/schema";

/* ------------------------------------------------------------------------------------------------
 * Expression IR recorded by the permission DSL
 * ---------------------------------------------------------------------------------------------- */

/** A walk over forward (to-one) relations from the current scope row, or from the viewer row. */
export interface PathRef {
  readonly root: "row" | "viewer";
  readonly rels: readonly string[];
  readonly field: string;
}

export type Value = { readonly t: "lit"; readonly v: unknown } | { readonly t: "viewerId" };

export type Expr =
  | { readonly t: "true" }
  | { readonly t: "false" }
  | { readonly t: "public" }
  /** Any signed-in viewer (not anonymous sessions). */
  | { readonly t: "authenticated" }
  | { readonly t: "and"; readonly items: readonly Expr[] }
  | { readonly t: "or"; readonly items: readonly Expr[] }
  | { readonly t: "not"; readonly item: Expr }
  | { readonly t: "cmp"; readonly ref: PathRef; readonly op: "eq" | "ne" | "in" | "nin"; readonly value: Value | readonly unknown[] }
  /** `∃ child ∈ (row.rels…).inverse : where(child)` */
  | { readonly t: "some"; readonly rels: readonly string[]; readonly inverse: string; readonly where: Expr }
  /** The read rule of the model reached by `rels`, optionally without some named branches. */
  | { readonly t: "canRead"; readonly rels: readonly string[]; readonly except: readonly string[] }
  /** Names a branch so its group kind is stable and it can be excluded via `canRead({ except })`. */
  | { readonly t: "named"; readonly name: string; readonly item: Expr }
  /** Membership in an explicitly defined group (escape hatch), anchored at `ref` (or global when null). */
  | { readonly t: "explicit"; readonly name: string; readonly ref: PathRef | null };

const EXPR = Symbol.for("clientdb.expr");

export interface ExprNode {
  readonly [EXPR]: Expr;
}

export function toExpr(value: ExprNode | Expr | boolean): Expr {
  if (typeof value === "boolean") return { t: value ? "true" : "false" };
  if (EXPR in (value as object)) return (value as ExprNode)[EXPR];
  return value as Expr;
}

function node(expr: Expr): ExprNode {
  return { [EXPR]: expr };
}

/* ------------------------------------------------------------------------------------------------
 * Typed proxies
 * ---------------------------------------------------------------------------------------------- */

declare const viewerIdBrand: unique symbol;
export interface ViewerIdRef {
  readonly [viewerIdBrand]: true;
}

export type FieldRef<T> = FieldOps<T> & ExprNodeIfBoolean<T>;

export interface FieldOps<T> {
  is(value: T | (T extends string ? ViewerIdRef : never)): ExprNode;
  isNot(value: T | (T extends string ? ViewerIdRef : never)): ExprNode;
  in(values: readonly Exclude<T, null>[]): ExprNode;
  notIn(values: readonly Exclude<T, null>[]): ExprNode;
  isNull(): ExprNode;
  notNull(): ExprNode;
}

/** Boolean fields can be used directly as predicates: `and(i.hidden, …)`. */
type ExprNodeIfBoolean<T> = [Exclude<T, null>] extends [boolean] ? ExprNode : {};

export interface CollectionRef<S extends AnySchema, N extends string> {
  some(where: (row: RowRef<S, N>) => ExprNode | boolean): ExprNode;
}

export type RowRef<S extends AnySchema, N extends string> = {
  readonly [F in keyof Row<S, N & ModelNames<S>>]-?: FieldRef<Row<S, N & ModelNames<S>>[F]>;
} & {
  readonly [R in keyof ForwardRelations<S, N>]: ForwardRelations<S, N>[R] extends { target: infer T extends string } ? RowRef<S, T> : never;
} & {
  readonly [R in keyof InverseRelations<S, N>]: InverseRelations<S, N>[R] extends { source: infer T extends string } ? CollectionRef<S, T> : never;
} & {
  /** This row is visible to the viewer under its own model's read rule. */
  canRead(options?: { except?: readonly string[] }): ExprNode;
};

export interface Viewer<S extends AnySchema, V extends string> {
  readonly id: ViewerIdRef;
  /** The viewer's own row (e.g. `viewer.row.role.in([...])`). */
  readonly row: RowRef<S, V>;
}

const VIEWER_ID: Value = { t: "viewerId" };
const viewerIdToken = { __viewerId: true } as unknown as ViewerIdRef;

function toValue(value: unknown): Value {
  return value === viewerIdToken ? VIEWER_ID : { t: "lit", v: value };
}

function fieldRef(ref: PathRef): FieldRef<unknown> & ExprNode {
  const cmp = (op: "eq" | "ne", value: unknown): ExprNode => node({ t: "cmp", ref, op, value: toValue(value) });
  return {
    [EXPR]: { t: "cmp", ref, op: "eq", value: { t: "lit", v: true } },
    is: (value: unknown) => cmp("eq", value),
    isNot: (value: unknown) => cmp("ne", value),
    in: (values: readonly unknown[]) => node({ t: "cmp", ref, op: "in", value: values }),
    notIn: (values: readonly unknown[]) => node({ t: "cmp", ref, op: "nin", value: values }),
    isNull: () => cmp("eq", null),
    notNull: () => cmp("ne", null),
  } as FieldRef<unknown> & ExprNode;
}

export function rowRef(schema: AnySchema, model: string, root: "row" | "viewer", rels: readonly string[] = []): unknown {
  const meta = schema.meta[model];
  if (!meta) throw new Error(`Unknown model "${model}"`);
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        if (prop === "canRead") {
          if (root !== "row") throw new Error("canRead() is not available on the viewer row");
          return (options?: { except?: readonly string[] }) => node({ t: "canRead", rels, except: options?.except ?? [] });
        }
        if (prop in meta.fields) return fieldRef({ root, rels, field: prop });
        const forward = meta.forward[prop];
        if (forward) return rowRef(schema, forward.target, root, [...rels, prop]);
        const inverse = meta.inverse[prop];
        if (inverse) {
          if (root !== "row") throw new Error("Collections on the viewer row are not supported in rules");
          return {
            some: (where: (row: unknown) => ExprNode | boolean) =>
              node({ t: "some", rels, inverse: prop, where: toExpr(where(rowRef(schema, inverse.source, "row"))) }),
          };
        }
        throw new Error(`Unknown field or relation "${prop}" on ${model}`);
      },
    },
  );
}

/* ------------------------------------------------------------------------------------------------
 * definePermissions
 * ---------------------------------------------------------------------------------------------- */

export type Rule<S extends AnySchema, N extends string> = (row: RowRef<S, N>) => ExprNode | boolean;

type Preset<S extends AnySchema, N extends ModelNames<S>> = { [F in keyof Row<S, N>]?: Row<S, N>[F] | ViewerIdRef };

export interface ModelPermissions<S extends AnySchema, N extends ModelNames<S>> {
  readonly read?: Rule<S, N>;
  readonly create?: { readonly when: Rule<S, N>; readonly preset?: Preset<S, N> };
  readonly update?: {
    readonly when: Rule<S, N>;
    /** Allowed fields; a function value is an extra rule for writing that field. Default: all fields. */
    readonly fields?: readonly (keyof Row<S, N>)[] | { readonly [F in keyof Row<S, N>]?: true | Rule<S, N> };
  };
  readonly delete?: { readonly when: Rule<S, N> };
  /** Governs archive and unarchive. */
  readonly archive?: { readonly when: Rule<S, N> };
  /** Arbitrary async check run in the write transaction (aggregates are fine here). Return an error message to refuse. */
  readonly validate?: (input: ValidateInput) => Promise<string | null> | string | null;
}

export interface ValidateInput {
  readonly op: "create" | "update" | "delete" | "archive" | "unarchive";
  readonly before: Record<string, unknown> | null;
  readonly after: Record<string, unknown> | null;
  readonly viewerId: string | null;
  readonly db: { find(model: string, field: string, value: unknown): Promise<Record<string, unknown>[]> };
}

/**
 * An explicitly defined group (escape hatch for rules outside the routable fragment). `members` returns
 * the anchor ids the viewer belongs to (`"*"` for a global group); `affects` maps writes to the viewers
 * whose membership must be recomputed (`"*"` = every viewer of the tenant).
 */
export interface ExplicitGroup {
  members(viewerId: string, db: import("./interpret").DataAccess): Promise<readonly string[]> | readonly string[];
  readonly affects?: Readonly<Record<string, (row: Record<string, unknown>) => string | readonly string[] | null | "*">>;
}

export interface PermissionHelpers<S extends AnySchema, V extends string> {
  readonly viewer: Viewer<S, V>;
  and(...items: (ExprNode | boolean)[]): ExprNode;
  or(...items: (ExprNode | boolean)[]): ExprNode;
  not(item: ExprNode | boolean): ExprNode;
  /** Visible to everyone, including anonymous sessions. */
  readonly public: ExprNode;
  /**
   * Any signed-in viewer. A read branch without a viewer condition must say so explicitly:
   * `and(authenticated, not(i.hidden))`; `not(i.hidden)` alone is a compile error.
   */
  readonly authenticated: ExprNode;
  /** Names a branch: stable group-kind name, excludable with `canRead({ except })`. */
  named(name: string, item: ExprNode | boolean): ExprNode;
  /** Membership in an explicit group (see `groups` option), anchored at a field of the row or global. */
  group(name: string, anchor?: FieldRef<string> | FieldRef<string | null>): ExprNode;
}

export type PermissionsInput<S extends AnySchema> = { readonly [N in ModelNames<S>]?: ModelPermissions<S, N> };

export interface Permissions<S extends AnySchema = AnySchema> {
  readonly schema: S;
  readonly viewerModel: string;
  readonly read: Readonly<Record<string, Expr>>;
  readonly groups: Readonly<Record<string, ExplicitGroup>>;
  validator(model: string): ModelPermissions<AnySchema, string>["validate"] | undefined;
  rule(model: string, kind: "create" | "update" | "delete" | "archive"): Expr | null;
  fieldRule(model: string, field: string): Expr | null | "forbidden";
  preset(model: string): Record<string, Value>;
}

export function definePermissions<S extends AnySchema, const V extends ModelNames<S>>(
  schema: S,
  options: { readonly viewer: V; readonly groups?: Readonly<Record<string, ExplicitGroup>> },
  define: (helpers: PermissionHelpers<S, V>) => PermissionsInput<S>,
): Permissions<S> {
  const helpers: PermissionHelpers<S, V> = {
    viewer: { id: viewerIdToken, row: rowRef(schema, options.viewer, "viewer") as RowRef<S, V> },
    and: (...items) => node({ t: "and", items: items.map(toExpr) }),
    or: (...items) => node({ t: "or", items: items.map(toExpr) }),
    not: (item) => node({ t: "not", item: toExpr(item) }),
    public: node({ t: "public" }),
    authenticated: node({ t: "authenticated" }),
    named: (name, item) => node({ t: "named", name, item: toExpr(item) }),
    group: (name, anchor) => {
      if (!options.groups?.[name]) throw new Error(`Unknown explicit group "${name}"`);
      const ref = anchor ? ((toExpr(anchor as unknown as ExprNode) as Extract<Expr, { t: "cmp" }>).ref) : null;
      return node({ t: "explicit", name, ref });
    },
  };
  const input = define(helpers);
  const record = (model: string, fn: Rule<S, never> | undefined): Expr | null =>
    fn ? toExpr((fn as (row: unknown) => ExprNode | boolean)(rowRef(schema, model, "row"))) : null;

  const read: Record<string, Expr> = {};
  const writes: Record<string, Partial<Record<"create" | "update" | "delete" | "archive", Expr>>> = {};
  const fieldRules: Record<string, Record<string, Expr | null> | null> = {};
  const presets: Record<string, Record<string, Value>> = {};

  for (const [model, perms] of Object.entries(input as Record<string, ModelPermissions<S, never> | undefined>)) {
    if (!perms) continue;
    if (!schema.meta[model]) throw new Error(`Permissions for unknown model "${model}"`);
    const r = record(model, perms.read as never);
    if (r) read[model] = r;
    writes[model] = {};
    for (const kind of ["create", "update", "delete", "archive"] as const) {
      const rule = perms[kind] as { when: Rule<S, never> } | undefined;
      if (rule) writes[model]![kind] = record(model, rule.when)!;
    }
    const fields = perms.update?.fields as readonly string[] | Record<string, true | Rule<S, never>> | undefined;
    if (!fields) fieldRules[model] = null;
    else if (Array.isArray(fields)) fieldRules[model] = Object.fromEntries(fields.map((f) => [f, null]));
    else fieldRules[model] = Object.fromEntries(Object.entries(fields).map(([f, v]) => [f, v === true ? null : record(model, v as never)]));
    presets[model] = Object.fromEntries(Object.entries(perms.create?.preset ?? {}).map(([f, v]) => [f, toValue(v)]));
  }

  return {
    schema,
    viewerModel: options.viewer,
    read,
    groups: options.groups ?? {},
    validator: (model) => (input as Record<string, { validate?: ModelPermissions<AnySchema, string>["validate"] } | undefined>)[model]?.validate,
    rule: (model, kind) => writes[model]?.[kind] ?? null,
    fieldRule: (model, field) => {
      const rules = fieldRules[model];
      if (rules === undefined || rules === null) return null;
      if (!(field in rules)) return "forbidden";
      return rules[field] ?? null;
    },
    preset: (model) => presets[model] ?? {},
  };
}
