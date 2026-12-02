import { hashString, stableStringify, type AnySchema, type ClientModelNames, type ViewerModel, type ForwardRelations, type InverseRelations, type ModelNames, type Row } from "@clientdb/schema";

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
  /**
   * A branch label from `$.anyOf({ label: … })`: shown in `explain()` and rejections, excludable with
   * `canRead({ except })`, but never a group-kind name (the same label may appear in many models).
   */
  | { readonly t: "label"; readonly name: string; readonly item: Expr }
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
 * Rules: createRules, rules(model, …), rules.fn, definePermissions
 * ---------------------------------------------------------------------------------------------- */

export type Rule<S extends AnySchema, N extends string> = (row: RowRef<S, N>) => ExprNode | boolean;

type Enforced<S extends AnySchema, N extends ModelNames<S>> = { [F in keyof Row<S, N>]?: Row<S, N>[F] | ViewerIdRef };

export interface ModelPermissions<S extends AnySchema, N extends ModelNames<S>> {
  readonly read?: Rule<S, N>;
  /**
   * `enforce`: fields that must equal the given value (`$.viewer.id` or a literal) on every row the viewer
   * creates, and on updates that change them. A write with another value is rejected; nothing is filled in.
   */
  readonly create?: { readonly when: Rule<S, N>; readonly enforce?: Enforced<S, N> };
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
  readonly operation: "create" | "update" | "delete" | "archive" | "unarchive";
  readonly before: Record<string, unknown> | null;
  readonly after: Record<string, unknown> | null;
  /** The verified viewer's id (null for system writes). */
  readonly viewer: string | null;
  readonly db: { find(model: string, field: string, value: unknown): Promise<Record<string, unknown>[]> };
}

/**
 * An explicitly defined group (escape hatch for rules outside the routable fragment). `members` returns
 * the anchor ids the viewer belongs to (`"*"` for a global group); `affects` maps writes to the viewers
 * whose membership must be recomputed (`"*"` = every viewer of the tenant).
 */
export interface ExplicitGroup {
  members(viewer: string, db: import("./interpret").DataAccess): Promise<readonly string[]> | readonly string[];
  readonly affects?: Readonly<Record<string, (row: Record<string, unknown>) => string | readonly string[] | null | "*">>;
}

/** A condition, or (in `$.anyOf`) a list of conditions that must all hold. */
export type Condition = ExprNode | boolean;
export type Branch = Condition | readonly Condition[];

export interface PermissionHelpers<S extends AnySchema, V extends string> {
  readonly viewer: Viewer<S, V>;
  /** Every condition holds. */
  and(...items: Condition[]): ExprNode;
  /** At least one condition holds. */
  or(...items: Condition[]): ExprNode;
  not(item: Condition): ExprNode;
  /**
   * Labeled branches, at least one of which holds. A branch is a condition or a list of conditions that
   * must all hold. Labels appear in `explain()` and rejections and work with `canRead({ except })`.
   *
   * ```ts
   * $.anyOf({ author: todo.authorId.is($.viewer.id), team: [todo.isPrivate.is(false), isMember(todo.project)] })
   * ```
   */
  anyOf(branches: Readonly<Record<string, Branch>>): ExprNode;
  /** Visible to everyone, including anonymous sessions. */
  readonly public: ExprNode;
  /**
   * Any signed-in viewer. A read branch without a viewer condition must say so explicitly:
   * `$.and($.authenticated, todo.isPrivate.is(false))`; the condition alone is a compile error.
   */
  readonly authenticated: ExprNode;
  /** Names a condition: a stable, readable group id, excludable with `canRead({ except })`. */
  named(name: string, item: Condition): ExprNode;
  /** Membership in an explicit group (see `groups` option), anchored at a field of the row or global. */
  group(name: string, anchor?: FieldRef<string> | FieldRef<string | null>): ExprNode;
}

interface RulesOrigin {
  readonly schema: AnySchema;
  readonly viewer: string;
  readonly groups: Readonly<Record<string, ExplicitGroup>>;
}

const RULE_SET = Symbol.for("clientdb.ruleSet");

/** The rules of one model, from `rules(model, { … })`; combine them with `definePermissions`. */
export interface RuleSet<S extends AnySchema = AnySchema> {
  readonly [RULE_SET]: RulesOrigin;
  readonly model: ModelNames<S>;
  readonly permissions: ModelPermissions<S, never>;
}

export interface Rules<S extends AnySchema> {
  /**
   * The rules of one model: who may read it, and who may create, update, delete or archive its rows.
   * Models marked `serverOnly` in the schema never sync and take no rules.
   */
  <N extends ClientModelNames<S>>(model: N, permissions: ModelPermissions<S, N>): RuleSet<S>;
  /**
   * A reusable, typed condition on rows of `model`. `name` is optional: it gives the condition a readable,
   * stable group id (as `named()` does); without it the id is derived from the condition itself.
   */
  fn<N extends ModelNames<S>>(model: N, condition: (row: RowRef<S, N>) => Condition, options?: { readonly name?: string }): (row: RowRef<S, N>) => ExprNode;
}

function branchExpr(branch: Branch): Expr {
  return Array.isArray(branch) ? { t: "and", items: (branch as readonly Condition[]).map(toExpr) } : toExpr(branch as Condition);
}

/**
 * The permission helpers (`$`) and the typed `rules` function for one schema. Call it once and share the
 * result between permission files. `viewer` is the model whose rows are users (default: the model `user`).
 *
 * ```ts
 * export const { $, rules } = createRules(schema);
 * ```
 */
export function createRules<S extends AnySchema, const V extends ModelNames<S> = Extract<ViewerModel<S>, ModelNames<S>>>(
  schema: S,
  options: { readonly viewer?: V; readonly groups?: Readonly<Record<string, ExplicitGroup>> } = {},
): { readonly $: PermissionHelpers<S, V>; readonly rules: Rules<S> } {
  if (options.viewer && schema.viewer && options.viewer !== schema.viewer) {
    throw new Error(`createRules: viewer "${options.viewer}" differs from the schema's viewer model "${schema.viewer}"`);
  }
  const viewer = (options.viewer ?? schema.viewer) as V;
  if (!viewer) throw new Error(`createRules: the schema has no viewer model; declare it with schema(models, relations, { viewer: "<model whose rows are users>" })`);
  if (!schema.meta[viewer]) throw new Error(`createRules: unknown viewer model "${viewer}"`);
  const origin: RulesOrigin = { schema, viewer, groups: options.groups ?? {} };
  const and = (...items: Condition[]) => node({ t: "and", items: items.map(toExpr) });
  const or = (...items: Condition[]) => node({ t: "or", items: items.map(toExpr) });
  const $: PermissionHelpers<S, V> = {
    viewer: { id: viewerIdToken, row: rowRef(schema, viewer, "viewer") as RowRef<S, V> },
    and,
    or,
    not: (item) => node({ t: "not", item: toExpr(item) }),
    anyOf: (branches) => {
      const entries = Object.entries(branches);
      if (entries.length === 0) throw new Error("$.anyOf needs at least one branch");
      return node({ t: "or", items: entries.map(([name, branch]): Expr => ({ t: "label", name, item: branchExpr(branch) })) });
    },
    public: node({ t: "public" }),
    authenticated: node({ t: "authenticated" }),
    named: (name, item) => node({ t: "named", name, item: toExpr(item) }),
    group: (name, anchor) => {
      if (!origin.groups[name]) throw new Error(`Unknown explicit group "${name}"`);
      const ref = anchor ? (toExpr(anchor as unknown as ExprNode) as Extract<Expr, { t: "cmp" }>).ref : null;
      return node({ t: "explicit", name, ref });
    },
  };
  const rules = ((model: string, permissions: ModelPermissions<S, never>): RuleSet<S> => {
    if (!schema.meta[model]) throw new Error(`rules: unknown model "${model}"`);
    if ((permissions as unknown) === "server-only") {
      throw new Error(`rules("${model}", "server-only") was removed: mark the model \`serverOnly: true\` in the schema (\`serverOnly: [...]\` in fromPrisma) instead`);
    }
    if (schema.meta[model]!.serverOnly) throw new Error(`rules: "${model}" is serverOnly in the schema, so it never syncs and takes no rules`);
    return { [RULE_SET]: origin, model: model as ModelNames<S>, permissions };
  }) as Rules<S>;
  rules.fn = (model, condition, fnOptions) => {
    if (!schema.meta[model]) throw new Error(`rules.fn: unknown model "${model}"`);
    const name = fnOptions?.name;
    return (row) => {
      const expr = toExpr(condition(row));
      return node(name ? { t: "named", name, item: expr } : expr);
    };
  };
  return { $, rules };
}

export interface Permissions<S extends AnySchema = AnySchema> {
  readonly schema: S;
  readonly viewerModel: string;
  readonly read: Readonly<Record<string, Expr>>;
  readonly groups: Readonly<Record<string, ExplicitGroup>>;
  validator(model: string): ModelPermissions<AnySchema, string>["validate"] | undefined;
  rule(model: string, kind: "create" | "update" | "delete" | "archive"): Expr | null;
  fieldRule(model: string, field: string): Expr | null | "forbidden";
  enforced(model: string): Readonly<Record<string, Value>>;
  /** Changes whenever any rule changes: read and write rules, field rules, `enforce`, `validate` and explicit groups. */
  readonly fingerprint: string;
}

/** Labels of the top-level `$.anyOf` branches of a rule (for rejection messages), or none. */
export function branchLabels(expr: Expr): string[] {
  if (expr.t === "label") return [expr.name];
  if (expr.t !== "or") return [];
  return expr.items.flatMap((item) => (item.t === "label" ? [item.name] : []));
}

function isRuleSet(value: unknown): value is RuleSet<AnySchema> {
  return typeof value === "object" && value !== null && RULE_SET in value;
}

/**
 * Combines the rules of every model, given as a list or as a module of rule sets (other values are
 * ignored, so a barrel file works). The schema comes from the rules.
 *
 * ```ts
 * import * as modelRules from "./rules"; // rules/index.ts re-exports each model file
 * export const permissions = definePermissions(modelRules);
 * ```
 *
 * An owned child (`owned: true` relation) without a read rule is readable exactly when its owner is
 * (`owner.canRead()`); its writes still need rules.
 *
 * `strict` (default: on outside production) makes any other model without rules an error; mark models that
 * never sync `serverOnly: true` in the schema. Without strict, models without rules simply never sync.
 */
export function definePermissions<S extends AnySchema>(input: readonly RuleSet<S>[] | Readonly<Record<string, unknown>>, options: { readonly strict?: boolean } = {}): Permissions<S> {
  const sets = (Array.isArray(input) ? input : Object.values(input)).filter(isRuleSet) as RuleSet<S>[];
  const origin = sets[0]?.[RULE_SET];
  if (!origin) throw new Error("definePermissions needs at least one rule set (rules(model, { … }))");
  const schema = origin.schema as S;
  const byModel: Record<string, ModelPermissions<S, never>> = {};
  const declared = new Set<string>();
  for (const set of sets) {
    if (set[RULE_SET] !== origin) throw new Error(`definePermissions: the rules of "${set.model}" come from another createRules() call`);
    if (declared.has(set.model)) throw new Error(`definePermissions: "${set.model}" has rules in two rule sets`);
    declared.add(set.model);
    byModel[set.model] = set.permissions;
  }
  const record = (model: string, fn: Rule<S, never> | undefined): Expr | null =>
    fn ? toExpr((fn as (row: unknown) => ExprNode | boolean)(rowRef(schema, model, "row"))) : null;

  const read: Record<string, Expr> = {};
  const writes: Record<string, Partial<Record<"create" | "update" | "delete" | "archive", Expr>>> = {};
  const fieldRules: Record<string, Record<string, Expr | null> | null> = {};
  const enforced: Record<string, Record<string, Value>> = {};

  for (const [model, perms] of Object.entries(byModel)) {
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
    enforced[model] = Object.fromEntries(Object.entries(perms.create?.enforce ?? {}).map(([f, v]) => [f, toValue(v)]));
  }

  // An owned child without a read rule is readable exactly when its owner is (once the owner is readable).
  for (let added = true; added; ) {
    added = false;
    for (const meta of Object.values(schema.meta)) {
      if (meta.serverOnly || !meta.owner || read[meta.name] || !read[meta.owner.target]) continue;
      read[meta.name] = { t: "canRead", rels: [meta.owner.name], except: [] };
      added = true;
    }
  }

  const production = typeof process !== "undefined" && process.env?.NODE_ENV === "production";
  if (options.strict ?? !production) {
    const missing = Object.values(schema.meta).filter((meta) => !meta.serverOnly && !declared.has(meta.name) && !read[meta.name]).map((meta) => meta.name);
    if (missing.length) {
      throw new Error(
        `definePermissions: no rules for ${missing.join(", ")}. Add rules("${missing[0]}", { read: … }) to sync it, or mark it \`serverOnly: true\` in the schema (\`serverOnly: [...]\` in fromPrisma) to keep it off clients. ` +
          `(Checked outside production; pass { strict: false } to let models without rules silently not sync.)`,
      );
    }
  }

  const source = (fn: unknown) => (typeof fn === "function" ? fn.toString() : null);
  const fingerprint = hashString(
    stableStringify({
      schema: schema.hash,
      viewer: origin.viewer,
      read,
      writes,
      fieldRules,
      enforced,
      validate: Object.fromEntries(Object.entries(byModel).map(([model, perms]) => [model, source(perms.validate)])),
      groups: Object.fromEntries(
        Object.entries(origin.groups).map(([name, group]) => [
          name,
          { members: source(group.members), affects: Object.fromEntries(Object.entries(group.affects ?? {}).map(([model, fn]) => [model, source(fn)])) },
        ]),
      ),
    }),
  );

  return {
    fingerprint,
    schema,
    viewerModel: origin.viewer,
    read,
    groups: origin.groups,
    validator: (model) => byModel[model]?.validate as ModelPermissions<AnySchema, string>["validate"] | undefined,
    rule: (model, kind) => writes[model]?.[kind] ?? null,
    fieldRule: (model, field) => {
      const rules = fieldRules[model];
      if (rules === undefined || rules === null) return null;
      if (!(field in rules)) return "forbidden";
      return rules[field] ?? null;
    },
    enforced: (model) => enforced[model] ?? {},
  };
}
