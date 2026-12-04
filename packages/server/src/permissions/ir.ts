import { operatorsFor, type WhereOperator } from "@clientdb/core";
import {
  hashString,
  isClaim,
  stableStringify,
  type AnySchema,
  type Claim,
  type ClaimKind,
  type ClientModelNames,
  type FieldIsRestricted,
  type FieldsOf,
  type ForwardRelations,
  type InverseRelations,
  type ModelMeta,
  type ModelNames,
  type Row,
  type Update,
  type ViewerModel,
} from "@clientdb/schema";

/* ------------------------------------------------------------------------------------------------
 * Expression IR recorded by the permission DSL
 * ---------------------------------------------------------------------------------------------- */

/** A walk over forward (to-one) relations from the current scope row, or from the viewer row. */
export interface PathRef {
  readonly root: "row" | "viewer";
  readonly rels: readonly string[];
  readonly field: string;
}

/** A literal, the viewer's id, or the value of a session claim (`$.claim(currentTeamClaim)`). */
export type Value = { readonly t: "lit"; readonly v: unknown } | { readonly t: "viewerId" } | { readonly t: "claim"; readonly name: string; readonly kind: ClaimKind };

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
  /** The read rule of the model reached by `rels`. */
  | { readonly t: "canRead"; readonly rels: readonly string[] }
  /** Names a branch so its viewer-side kind is stable. */
  | { readonly t: "named"; readonly name: string; readonly item: Expr }
  /**
   * A branch label from `$.anyOf({ label: … })`: shown in `explain()` and rejections, but never a viewer-side kind
   * name (the same label may appear in many models).
   */
  | { readonly t: "label"; readonly name: string; readonly item: Expr }
  /** Membership in an explicitly defined group (escape hatch), anchored at `ref` (or global when null). */
  | { readonly t: "explicit"; readonly name: string; readonly ref: PathRef | null }
  /** The session's yes-or-no claim is set (`$.claim(staffClaim)`). */
  | { readonly t: "claim"; readonly name: string; readonly kind: ClaimKind };

const EXPR = Symbol.for("clientdb.expr");

export interface ExprNode {
  readonly [EXPR]: Expr;
}

export function toExpr(value: ExprNode | Expr | boolean): Expr {
  if (typeof value === "boolean") return { t: value ? "true" : "false" };
  if (isClaim(value)) throw new Error(`the claim "${value.name}" is read through $: $.claim(${value.name}Claim)`);
  if (CLAIM_REF in (value as object)) {
    const { name } = (value as unknown as Record<typeof CLAIM_REF, Claim>)[CLAIM_REF];
    throw new Error(`the claim "${name}" holds a value, so $.claim(…) of it isn't a condition by itself; compare a column with it: row.teamId.is($.claim(…))`);
  }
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
declare const rowModel: unique symbol;
declare const claimRefBrand: unique symbol;
export interface ViewerIdRef {
  readonly [viewerIdBrand]: true;
}

/** A session claim's value in a rule (`$.claim(currentTeamClaim)`): compare a text field with it. */
export interface ClaimRef {
  readonly [claimRefBrand]: true;
}

/** What a field compares with: `T`, and on text fields the viewer's id or a claim's value. */
type Comparable<T> = T | (T extends string ? ViewerIdRef | ClaimRef : never);

export type FieldRef<T> = FieldOps<T> & ExprNodeIfBoolean<T>;

export interface FieldOps<T> {
  is(value: Comparable<T>): ExprNode;
  isNot(value: Comparable<T>): ExprNode;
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
  readonly [rowModel]: N;
};

/** A row a rule reaches: the rule's own row, a related row (`comment.todo`) or a row inside `some()`. */
export type AnyRowRef = { readonly [rowModel]: string };

export interface Viewer<S extends AnySchema, V extends string> {
  readonly id: ViewerIdRef;
  /** The viewer's own row (e.g. `viewer.row.role.in([...])`). */
  readonly row: RowRef<S, V>;
}

const VIEWER_ID: Value = { t: "viewerId" };
const viewerIdToken = { __viewerId: true } as unknown as ViewerIdRef;

const CLAIM_REF = Symbol.for("clientdb.claimRef");

function toValue(value: unknown): Value {
  if (value === viewerIdToken) return VIEWER_ID;
  if (typeof value === "object" && value !== null && CLAIM_REF in value) {
    const declared = (value as Record<typeof CLAIM_REF, Claim>)[CLAIM_REF];
    return { t: "claim", name: declared.name, kind: declared.kind };
  }
  if (typeof value === "object" && value !== null && EXPR in value && (value as ExprNode)[EXPR].t === "claim") {
    const name = ((value as ExprNode)[EXPR] as { name: string }).name;
    throw new Error(`the claim "${name}" is yes or no: use $.claim(…) of it as a condition, not as a value`);
  }
  if (isClaim(value)) throw new Error(`the claim "${value.name}" is read through $: row.teamId.is($.claim(${value.name}Claim))`);
  return { t: "lit", v: value };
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

const ROW_ORIGIN = Symbol.for("clientdb.rowOrigin");

interface RowOrigin {
  readonly schema: AnySchema;
  readonly model: string;
  readonly root: "row" | "viewer";
  readonly rels: readonly string[];
}

function originOf(row: unknown): RowOrigin | undefined {
  return typeof row === "object" && row !== null ? (row as Record<symbol, RowOrigin | undefined>)[ROW_ORIGIN] : undefined;
}

export function rowRef(schema: AnySchema, model: string, root: "row" | "viewer", rels: readonly string[] = []): unknown {
  const meta = schema.meta[model];
  if (!meta) throw new Error(`Unknown model "${model}"`);
  const origin: RowOrigin = { schema, model, root, rels };
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === ROW_ORIGIN) return origin;
        if (typeof prop !== "string") return undefined;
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
 * Rules: defineModelRules, defineRule, definePermissions
 * ---------------------------------------------------------------------------------------------- */

/** The schema's viewer model: the model whose rows are users. */
export type ViewerOf<S extends AnySchema> = Extract<ViewerModel<S>, ModelNames<S>>;

/** A rule on rows of model `N`. It receives the row and the permission helpers (`$`). */
export type Rule<S extends AnySchema, N extends string> = (row: RowRef<S, N>, $: PermissionHelpers<S>) => Condition;

/**
 * Always `never` once S is known. While S is still being inferred it is a `keyof` type, which keeps string
 * literals returned from `enforce: ($) => ({ status: "open" })` from widening to `string`.
 */
type LiteralHint<S> = keyof (S extends AnySchema ? unknown : never);

type Enforced<S extends AnySchema, N extends ModelNames<S>> = { [F in keyof Row<S, N>]?: Row<S, N>[F] | ViewerIdRef | ClaimRef | LiteralHint<S> };

export interface ModelPermissions<S extends AnySchema, N extends ModelNames<S>> {
  /**
   * Who may read rows: a rule, or `{ when, fields }` when the model has restricted fields. A viewer receives a
   * row when `when` holds, and a restricted field of it only when its rule in `fields` holds too.
   */
  readonly read?: Rule<S, N> | ([RestrictedField<S, N>] extends [never] ? never : ReadRule<S, N>);
  /**
   * `enforce`: fields that must equal the given value (`$.viewer.id`, a claim's value or a literal) on every row the viewer
   * creates, and on updates that change them: `enforce: ($) => ({ authorId: $.viewer.id })`. A write with
   * another value is rejected; nothing is filled in.
   */
  readonly create?: { readonly when: Rule<S, N>; readonly enforce?: Enforced<S, N> | (($: PermissionHelpers<S>) => Enforced<S, N>) };
  /**
   * Who may change which fields: one group `{ when, fields }`, or a list of them. An update passes when every
   * field it changes is in a group whose `when` holds before and after the change. `updatedAt` fields are
   * stamped automatically and belong to every group.
   */
  readonly update?: UpdateGroup<S, N> | readonly UpdateGroup<S, N>[];
  readonly delete?: { readonly when: Rule<S, N> };
  /** Governs archive and unarchive. */
  readonly archive?: { readonly when: Rule<S, N> };
  /**
   * Arbitrary async check run in the write transaction (aggregates are fine here). Return an error message to refuse.
   * `before` and `after` are rows of this model, and `db.find` reads rows of any model, typed by the schema.
   */
  readonly validate?: (input: ValidateInput<Row<S, N>, ValidateDatabase<S>>) => Promise<string | null> | string | null;
  /**
   * Allows server queries (`db.user.query({ where, orderBy, limit })`): the fields `where` may filter on, each with
   * its operators, and the largest page. Results are still limited to rows the viewer may read. Without it the model
   * can't be queried.
   */
  readonly query?: QueryRules<Omit<Row<S, N>, RestrictedField<S, N>>>;
}

/** Fields declared with `.restricted()`. */
export type RestrictedField<S extends AnySchema, N extends ModelNames<S>> = {
  [K in keyof FieldsOf<S, N>]: FieldIsRestricted<FieldsOf<S, N>[K]> extends true ? K : never;
}[keyof FieldsOf<S, N>] &
  string;

/** A read rule with field rules: the row when `when` holds, each restricted field when its rule holds too. */
export interface ReadRule<S extends AnySchema, N extends ModelNames<S>> {
  readonly when: Rule<S, N>;
  readonly fields: { readonly [F in RestrictedField<S, N>]?: Rule<S, N> };
}

/** Fields an update may change: every field but `id` and generated ones. */
export type WritableField<S extends AnySchema, N extends ModelNames<S>> = keyof Update<S, N> & string;

/** Fields that may change together, and the condition under which they may. */
export interface UpdateGroup<S extends AnySchema, N extends ModelNames<S>> {
  readonly when: Rule<S, N>;
  readonly fields: readonly WritableField<S, N>[];
}

/** An update group after `definePermissions` checked it. */
export interface ModelUpdateGroup {
  readonly when: Expr;
  readonly fields: readonly string[];
}

/** Operators a field of type `V` supports: text operators on text, ranges on text and numbers, `is`/`in` on all. */
export type OperatorsFor<V> = [Exclude<V, null>] extends [string]
  ? WhereOperator
  : [Exclude<V, null>] extends [number]
    ? "is" | "in" | "gt" | "gte" | "lt" | "lte"
    : [Exclude<V, null>] extends [boolean]
      ? "is" | "in"
      : never;

export interface QueryRules<R> {
  readonly fields: { readonly [F in keyof R as OperatorsFor<R[F]> extends never ? never : F]?: readonly OperatorsFor<R[F]>[] };
  readonly maxLimit: number;
}

/** A model's query rules after `definePermissions` checked them. */
export interface ModelQueryRules {
  readonly fields: Readonly<Record<string, readonly WhereOperator[]>>;
  readonly maxLimit: number;
}

/** Reads rows in `validate`'s transaction: rows of `model` whose `field` equals `value`. */
export interface ValidateDatabase<S extends AnySchema> {
  find<M extends ModelNames<S>>(model: M, field: keyof Row<S, M> & string, value: unknown): Promise<Row<S, M>[]>;
}

/** What `validate` receives: rows of the written model (`R`), and reads (`D`) typed by the schema. */
export interface ValidateInput<R extends object = Record<string, unknown>, D = { find(model: string, field: string, value: unknown): Promise<Record<string, unknown>[]> }> {
  readonly operation: "create" | "update" | "delete" | "archive" | "unarchive";
  readonly before: R | null;
  readonly after: R | null;
  /** The verified viewer's id (null for system writes). */
  readonly viewer: string | null;
  readonly db: D;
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

/** A condition, or (in `$.anyOf`) a list of conditions that must all hold. A yes-or-no claim (`$.claim(staffClaim)`) is a condition on the session. */
export type Condition = ExprNode | boolean;

/** What `$.claim(…)` gives: a condition for a yes-or-no claim, a value to compare a text field with for the others. */
export type ClaimRead<C extends Claim> = C["kind"] extends "boolean" ? ExprNode : ClaimRef;
export type Branch = Condition | readonly Condition[];

/** The permission helpers, passed to every rule as `$`. `$.viewer` is the schema's viewer model. */
export interface PermissionHelpers<S extends AnySchema, V extends string = ViewerOf<S>> {
  readonly viewer: Viewer<S, V>;
  /**
   * A claim the session callback set (`declareClaim`): a yes-or-no claim is a condition, `$.claim(staffClaim)`; the
   * others are values to compare a field with, `tag.teamId.is($.claim(currentTeamClaim))`. A claim is whatever the
   * callback sets: it grants exactly what the rules using it say, so the callback checks it, or the rule also checks
   * membership: `$.and(isMember(tag.team), tag.teamId.is($.claim(currentTeamClaim)))`.
   */
  readonly claim: <C extends Claim>(claim: C) => ClaimRead<C>;
  /** Every condition holds. */
  readonly and: (...items: Condition[]) => ExprNode;
  /** At least one condition holds. */
  readonly or: (...items: Condition[]) => ExprNode;
  readonly not: (item: Condition) => ExprNode;
  /**
   * Labeled branches, at least one of which holds. A branch is a condition or a list of conditions that
   * must all hold. Labels appear in `explain()` and rejections.
   *
   * ```ts
   * $.anyOf({ author: todo.authorId.is($.viewer.id), team: [todo.isPrivate.is(false), isMember(todo.project)] })
   * ```
   */
  readonly anyOf: (branches: Readonly<Record<string, Branch>>) => ExprNode;
  /** Visible to everyone, including anonymous sessions. */
  readonly public: ExprNode;
  /**
   * Any signed-in viewer. A read branch without a viewer condition must say so explicitly:
   * `$.and($.authenticated, todo.isPrivate.is(false))`; the condition alone is a compile error.
   */
  readonly authenticated: ExprNode;
  /** Names a condition: a stable, readable id for the viewer-side kind it compiles to. */
  readonly named: (name: string, item: Condition) => ExprNode;
  /**
   * The viewer may read `row` under its model's read rule: `$.canRead(comment.todo)` makes a comment readable
   * whenever its todo is: the whole read rule of the parent, one relation away.
   */
  readonly canRead: (row: AnyRowRef) => ExprNode;
  /** Membership in an explicit group (the `groups` option of `definePermissions`), anchored at a field of the row or global. */
  readonly group: (name: string, anchor?: FieldRef<string> | FieldRef<string | null>) => ExprNode;
}

const RULE_SET = Symbol.for("clientdb.ruleSet");

/** The rules of one model, from `defineModelRules`; combine them with `definePermissions`. */
export interface RuleSet<S extends AnySchema = AnySchema> {
  readonly [RULE_SET]: true;
  readonly schema: S;
  readonly model: ModelNames<S>;
  readonly permissions: ModelPermissions<S, never>;
}

function branchExpr(branch: Branch): Expr {
  return Array.isArray(branch) ? { t: "and", items: (branch as readonly Condition[]).map(toExpr) } : toExpr(branch as Condition);
}

function isSchema(value: unknown): value is AnySchema {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "meta" in value && "hash" in value;
}

function viewerModel(schema: AnySchema, caller: string): string {
  const viewer = schema.viewer;
  if (!viewer) throw new Error(`${caller}: the schema has no viewer model; add a \`user\` model, or name it with createSchema(models, { viewer: "<model whose rows are users>" })`);
  if (!schema.meta[viewer]) throw new Error(`${caller}: unknown viewer model "${viewer}"`);
  return viewer;
}

const helpersCache = new WeakMap<AnySchema, PermissionHelpers<AnySchema, string>>();

/** The `$` passed to rules: it depends only on the schema, so every rule of one schema shares it. */
function helpersFor<S extends AnySchema>(schema: S, caller: string): PermissionHelpers<S> {
  const cached = helpersCache.get(schema);
  if (cached) return cached as unknown as PermissionHelpers<S>;
  const viewer = viewerModel(schema, caller);
  const $: PermissionHelpers<AnySchema, string> = {
    viewer: { id: viewerIdToken, row: rowRef(schema, viewer, "viewer") as RowRef<AnySchema, string> },
    claim: (declared: Claim) => {
      if (!isClaim(declared)) throw new Error("$.claim takes a claim from declareClaim(name)");
      if (declared.kind === "boolean") return node({ t: "claim", name: declared.name, kind: declared.kind }) as never;
      return Object.freeze({ [CLAIM_REF]: declared }) as never;
    },
    and: (...items) => node({ t: "and", items: items.map(toExpr) }),
    or: (...items) => node({ t: "or", items: items.map(toExpr) }),
    not: (item) => node({ t: "not", item: toExpr(item) }),
    anyOf: (branches) => {
      const entries = Object.entries(branches);
      if (entries.length === 0) throw new Error("$.anyOf needs at least one branch");
      return node({ t: "or", items: entries.map(([name, branch]): Expr => ({ t: "label", name, item: branchExpr(branch) })) });
    },
    public: node({ t: "public" }),
    authenticated: node({ t: "authenticated" }),
    named: (name, item) => node({ t: "named", name, item: toExpr(item) }),
    canRead: (row: AnyRowRef, ...rest: unknown[]) => {
      if (rest.length) {
        throw new Error("$.canRead(row, { except }) was removed: a parent's read rule is used whole. Write the branches you allow explicitly, e.g. $.or($.and($.canRead(row.project), …), …)");
      }
      const origin = originOf(row);
      if (!origin) throw new Error("$.canRead takes a row from a rule, like $.canRead(comment.todo)");
      if (origin.schema !== schema) throw new Error("$.canRead: the row is from a different schema; build every rule from the schema passed to definePermissions");
      if (origin.root !== "row") throw new Error("$.canRead takes the rule's row or a row related to it, not $.viewer.row");
      return node({ t: "canRead", rels: origin.rels });
    },
    group: (name, anchor) => {
      const ref = anchor ? (toExpr(anchor as unknown as ExprNode) as Extract<Expr, { t: "cmp" }>).ref : null;
      return node({ t: "explicit", name, ref });
    },
  };
  helpersCache.set(schema, $);
  return $ as unknown as PermissionHelpers<S>;
}

/**
 * The rules of one model: who may read it, and who may create, update, delete or archive its rows. Every
 * rule receives the row and the permission helpers `$`. Models marked `serverOnly` in the schema never
 * sync and take no rules.
 *
 * ```ts
 * export const todoRules = defineModelRules(schema, "todo", {
 *   read: (todo, $) => {
 *     return todo.authorId.is($.viewer.id);
 *   },
 * });
 * ```
 */
export function defineModelRules<S extends AnySchema, N extends ClientModelNames<S>>(schema: S, model: N, permissions: ModelPermissions<NoInfer<S>, NoInfer<N>>): RuleSet<S> {
  if (!isSchema(schema)) {
    throw new Error(`defineModelRules takes the schema first: defineModelRules(schema, "${String(schema)}", { read, create, update, delete })`);
  }
  if (!schema.meta[model]) throw new Error(`defineModelRules: unknown model "${model}"`);
  if (schema.meta[model]!.serverOnly) throw new Error(`defineModelRules: "${model}" is serverOnly in the schema, so it never syncs and takes no rules`);
  helpersFor(schema, "defineModelRules");
  return { [RULE_SET]: true, schema, model, permissions: permissions as unknown as ModelPermissions<S, never> };
}

/**
 * A reusable, typed condition on rows of `model`, called from rules as `isMember(todo.team)`. `name` is
 * optional: it gives the condition a readable, stable group id (as `$.named()` does); without it the id is
 * derived from the condition itself.
 *
 * ```ts
 * export const isMember = defineRule(schema, "team", (team, $) => {
 *   return team.members.some((member) => member.userId.is($.viewer.id));
 * }, { name: "team.member" });
 * ```
 */
export function defineRule<S extends AnySchema, N extends ModelNames<S>>(
  schema: S,
  model: N,
  condition: (row: RowRef<NoInfer<S>, N>, $: PermissionHelpers<NoInfer<S>>) => Condition,
  options?: { readonly name?: string },
): (row: RowRef<S, N>) => ExprNode {
  if (!isSchema(schema)) throw new Error(`defineRule takes the schema first: defineRule(schema, "team", (team, $) => …, { name })`);
  if (!schema.meta[model]) throw new Error(`defineRule: unknown model "${model}"`);
  const $ = helpersFor(schema, "defineRule");
  const name = options?.name;
  const label = name ? `"${name}"` : `on "${model}"`;
  return (row) => {
    const origin = originOf(row);
    if (!origin) throw new Error(`defineRule ${label}: call it with a row from a rule, like isMember(todo.team)`);
    if (origin.schema !== schema) throw new Error(`defineRule ${label}: called with a row from a different schema; build every rule from the schema passed to definePermissions`);
    if (origin.model !== model) throw new Error(`defineRule ${label}: expects a "${model}" row, got a "${origin.model}" row`);
    const expr = toExpr(condition(row, $));
    return node(name ? { t: "named", name, item: expr } : expr);
  };
}

/** Adds a claim the rules read; two claims of one name must be of one kind. */
function addClaim(out: Map<string, ClaimKind>, name: string, kind: ClaimKind) {
  const known = out.get(name);
  if (known && known !== kind) {
    throw new Error(`definePermissions: two claims are named "${name}", of kinds ${known} and ${kind}; a claim's name is its id on the wire, so declare it once and import it`);
  }
  out.set(name, kind);
}

/** Adds the claims an expression reads. */
function collectClaims(expr: Expr, out: Map<string, ClaimKind>) {
  switch (expr.t) {
    case "claim":
      addClaim(out, expr.name, expr.kind);
      break;
    case "cmp": {
      const value = expr.value as Value;
      if (!Array.isArray(expr.value) && value.t === "claim") addClaim(out, value.name, value.kind);
      break;
    }
    case "and":
    case "or":
      for (const item of expr.items) collectClaims(item, out);
      break;
    case "not":
    case "named":
    case "label":
      collectClaims(expr.item, out);
      break;
    case "some":
      collectClaims(expr.where, out);
      break;
  }
}

function explicitGroups(expr: Expr, out: Set<string>): Set<string> {
  switch (expr.t) {
    case "explicit":
      out.add(expr.name);
      break;
    case "and":
    case "or":
      for (const item of expr.items) explicitGroups(item, out);
      break;
    case "not":
    case "named":
    case "label":
      explicitGroups(expr.item, out);
      break;
    case "some":
      explicitGroups(expr.where, out);
      break;
  }
  return out;
}

export interface Permissions<S extends AnySchema = AnySchema> {
  readonly schema: S;
  readonly viewerModel: string;
  readonly read: Readonly<Record<string, Expr>>;
  /** Field read rules per model and restricted field; a viewer reads the field when the row's and the field's rule hold. */
  readonly fieldRead: Readonly<Record<string, Readonly<Record<string, Expr>>>>;
  readonly groups: Readonly<Record<string, ExplicitGroup>>;
  /** The claims the rules read, by name: a session's claim of one of these names must be of this kind. */
  readonly claims: ReadonlyMap<string, ClaimKind>;
  validator(model: string): ModelPermissions<AnySchema, string>["validate"] | undefined;
  rule(model: string, kind: WriteKind): Expr | null;
  /** The model's update groups; none when its rows can't be updated. */
  updateGroups(model: string): readonly ModelUpdateGroup[];
  enforced(model: string): Readonly<Record<string, Value>>;
  /** The model's query rules, or null when it can't be queried. */
  query(model: string): ModelQueryRules | null;
  /** Changes whenever any rule changes: read, field read, write, update-group and query rules, `enforce`, `validate` and explicit groups. */
  readonly fingerprint: string;
}

type WriteKind = "create" | "delete" | "archive";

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
 * ignored, so a barrel file works). Every rule set must be built from `schema`.
 *
 * ```ts
 * import * as modelRules from "./rules"; // rules/index.ts re-exports each model file
 * export const permissions = definePermissions(schema, modelRules);
 * ```
 *
 * `strict` (default: on outside production) makes any synced model without a read rule an error: nothing is
 * readable implicitly (`read: (comment, $) => $.canRead(comment.todo)` reads like the todo); mark models that
 * never sync `serverOnly: true` in the schema. Without strict, models without a read rule simply never sync.
 * `groups` defines the explicit groups `$.group(name)` refers to.
 */
export function definePermissions<S extends AnySchema>(
  schema: S,
  rules: readonly RuleSet<NoInfer<S>>[] | Readonly<Record<string, unknown>>,
  options: { readonly strict?: boolean; readonly groups?: Readonly<Record<string, ExplicitGroup>> } = {},
): Permissions<S> {
  if (!isSchema(schema)) {
    throw new Error(
      "definePermissions takes the schema first: definePermissions(schema, [todoRules, …]), with each model's rules from defineModelRules(schema, \"todo\", { … })",
    );
  }
  if (typeof rules !== "object" || rules === null) throw new Error("definePermissions: pass the rule sets as a list: definePermissions(schema, [todoRules, …])");
  const viewer = viewerModel(schema, "definePermissions");
  const $ = helpersFor(schema, "definePermissions");
  const groups = options.groups ?? {};
  const sets = Array.isArray(rules) ? (rules as readonly unknown[]) : Object.values(rules).filter(isRuleSet);
  const byModel: Record<string, ModelPermissions<S, never>> = {};
  const declared = new Set<string>();
  for (const [index, set] of sets.entries()) {
    if (!isRuleSet(set)) throw new Error(`definePermissions: item ${index} isn't a rule set; build each one with defineModelRules(schema, model, { … })`);
    if (set.schema !== schema) throw new Error(`definePermissions: the rules of "${set.model}" were built from a different schema; build every rule set from the schema passed to definePermissions`);
    if (declared.has(set.model)) throw new Error(`definePermissions: "${set.model}" has rules in two rule sets`);
    declared.add(set.model);
    byModel[set.model] = set.permissions as ModelPermissions<S, never>;
  }
  const record = (model: string, fn: Rule<S, never> | undefined): Expr | null =>
    fn ? toExpr((fn as (row: unknown, helpers: unknown) => Condition)(rowRef(schema, model, "row"), $)) : null;

  const read: Record<string, Expr> = {};
  const fieldRead: Record<string, Record<string, Expr>> = {};
  const writes: Record<string, Partial<Record<WriteKind, Expr>>> = {};
  const updates: Record<string, ModelUpdateGroup[]> = {};
  const enforced: Record<string, Record<string, Value>> = {};
  const queries: Record<string, ModelQueryRules> = {};

  for (const [model, perms] of Object.entries(byModel)) {
    const readRule = perms.read as Rule<S, never> | ReadRule<AnySchema, string> | undefined;
    if (typeof readRule === "function") read[model] = record(model, readRule)!;
    else if (readRule !== undefined) {
      const fields = fieldRules(schema.meta[model]!, readRule);
      read[model] = record(model, readRule.when as never)!;
      fieldRead[model] = Object.fromEntries(Object.entries(fields).map(([field, rule]) => [field, record(model, rule as never)!]));
    }
    writes[model] = {};
    for (const kind of ["create", "delete", "archive"] as const) {
      const rule = perms[kind] as { when: Rule<S, never> } | undefined;
      if (rule) writes[model]![kind] = record(model, rule.when)!;
    }
    if (perms.update) updates[model] = updateGroups(schema.meta[model]!, perms.update as unknown as UpdateGroup<AnySchema, string> | readonly UpdateGroup<AnySchema, string>[], (rule) => record(model, rule as never)!);
    const enforce = perms.create?.enforce as Record<string, unknown> | ((helpers: unknown) => Record<string, unknown>) | undefined;
    const enforcedValues = typeof enforce === "function" ? enforce($) : (enforce ?? {});
    enforced[model] = Object.fromEntries(Object.entries(enforcedValues).map(([f, v]) => [f, toValue(v)]));
    if (perms.query) queries[model] = queryRules(schema.meta[model]!, perms.query as unknown as ModelQueryRules);
  }

  for (const expr of [...Object.values(read), ...Object.values(fieldRead).flatMap((fields) => Object.values(fields)), ...Object.values(writes).flatMap((rules) => Object.values(rules)), ...Object.values(updates).flatMap((groups) => groups.map((group) => group.when))]) {
    for (const name of explicitGroups(expr, new Set())) {
      if (!groups[name]) throw new Error(`definePermissions: unknown explicit group "${name}" in $.group(); define it with definePermissions(schema, rules, { groups: { ${name}: { members, affects } } })`);
    }
  }

  const claims = new Map<string, ClaimKind>();
  for (const expr of [...Object.values(read), ...Object.values(fieldRead).flatMap((fields) => Object.values(fields)), ...Object.values(writes).flatMap((rules) => Object.values(rules)), ...Object.values(updates).flatMap((groups) => groups.map((group) => group.when))]) {
    collectClaims(expr, claims);
  }
  for (const values of Object.values(enforced)) for (const value of Object.values(values)) if (value.t === "claim") addClaim(claims, value.name, value.kind);

  const production = typeof process !== "undefined" && process.env?.NODE_ENV === "production";
  if (options.strict ?? !production) {
    const missing = Object.values(schema.meta).filter((meta) => !meta.serverOnly && !read[meta.name]).map((meta) => meta.name);
    if (missing.length) {
      throw new Error(
        `definePermissions: no read rule for ${missing.join(", ")}. Add defineModelRules(schema, "${missing[0]}", { read: … }) to sync it (\`read: (row, $) => $.canRead(row.parent)\` to make it readable whenever its parent is), or mark it \`serverOnly: true\` in the schema (\`serverOnly: [...]\` in fromPrisma) to keep it off clients. ` +
          `(Checked outside production; pass { strict: false } to let models without a read rule silently not sync.)`,
      );
    }
    for (const meta of Object.values(schema.meta)) {
      if (meta.serverOnly || !read[meta.name]) continue;
      const unruled = meta.restrictedFields.filter((field) => !fieldRead[meta.name]?.[field]);
      if (unruled.length) {
        throw new Error(
          `definePermissions: ${unruled.map((field) => `${meta.name}.${field}`).join(", ")} ${unruled.length === 1 ? "is" : "are"} restricted but no field rule says who reads ${unruled.length === 1 ? "it" : "them"}: ` +
            `read: { when, fields: { ${unruled[0]}: (row, $) => … } } in defineModelRules(schema, "${meta.name}", …). (Checked outside production; without strict, nobody receives ${unruled.length === 1 ? "it" : "them"}.)`,
        );
      }
    }
  }

  const source = (fn: unknown) => (typeof fn === "function" ? fn.toString() : null);
  const fingerprint = hashString(
    stableStringify({
      schema: schema.hash,
      viewer,
      read,
      fieldRead,
      writes,
      updates,
      enforced,
      queries,
      validate: Object.fromEntries(Object.entries(byModel).map(([model, perms]) => [model, source(perms.validate)])),
      groups: Object.fromEntries(
        Object.entries(groups).map(([name, group]) => [
          name,
          { members: source(group.members), affects: Object.fromEntries(Object.entries(group.affects ?? {}).map(([model, fn]) => [model, source(fn)])) },
        ]),
      ),
    }),
  );

  return {
    fingerprint,
    schema,
    viewerModel: viewer,
    read,
    fieldRead,
    groups,
    claims,
    validator: (model) => byModel[model]?.validate as ModelPermissions<AnySchema, string>["validate"] | undefined,
    rule: (model, kind) => writes[model]?.[kind] ?? null,
    updateGroups: (model) => updates[model] ?? [],
    enforced: (model) => enforced[model] ?? {},
    query: (model) => queries[model] ?? null,
  };
}

function updateGroups(meta: ModelMeta, update: UpdateGroup<AnySchema, string> | readonly UpdateGroup<AnySchema, string>[], record: (rule: Rule<AnySchema, string>) => Expr): ModelUpdateGroup[] {
  const caller = `defineModelRules(schema, "${meta.name}", { update })`;
  const groups = Array.isArray(update) ? (update as readonly UpdateGroup<AnySchema, string>[]) : [update as UpdateGroup<AnySchema, string>];
  if (groups.length === 0) throw new Error(`${caller}: give at least one group { when, fields }, or leave update out`);
  return groups.map((group, index) => {
    const where = groups.length === 1 ? caller : `${caller}, group ${index + 1}`;
    if (typeof group?.when !== "function") throw new Error(`${where}: each group needs when: (row, $) => condition`);
    if (!Array.isArray(group.fields) || group.fields.length === 0) throw new Error(`${where}: list the fields the group may change in fields: ["…"]`);
    for (const field of group.fields as readonly string[]) {
      const config = meta.fields[field];
      if (!config) throw new Error(`${where}: unknown field "${field}"`);
      if (field === "id" || meta.idFrom?.includes(field)) throw new Error(`${where}: "${field}" identifies the row and can't change`);
      if (config.generated) throw new Error(`${where}: "${field}" is generated by the database; clients can't write it`);
    }
    return { when: record(group.when), fields: [...new Set(group.fields as readonly string[])] };
  });
}

function fieldRules(meta: ModelMeta, rule: ReadRule<AnySchema, string>): Record<string, Rule<AnySchema, string>> {
  const caller = `defineModelRules(schema, "${meta.name}", { read })`;
  if (typeof rule !== "object" || rule === null || typeof rule.when !== "function") throw new Error(`${caller}: read takes a rule (row, $) => condition, or { when, fields }`);
  if (typeof rule.fields !== "object" || rule.fields === null) throw new Error(`${caller}: fields maps restricted fields to rules: fields: { key: (row, $) => condition }`);
  const out: Record<string, Rule<AnySchema, string>> = {};
  for (const [field, fieldRule] of Object.entries(rule.fields as Record<string, unknown>)) {
    if (!meta.fields[field]) throw new Error(`${caller}: unknown field "${field}"`);
    if (!meta.restrictedFields.includes(field)) throw new Error(`${caller}: "${field}" isn't restricted; only fields declared with .restricted() take a field rule`);
    if (typeof fieldRule !== "function") throw new Error(`${caller}: the rule of "${field}" must be (row, $) => condition`);
    out[field] = fieldRule as Rule<AnySchema, string>;
  }
  return out;
}

function queryRules(meta: ModelMeta, rules: ModelQueryRules): ModelQueryRules {
  const caller = `defineModelRules(schema, "${meta.name}", { query })`;
  if (!Number.isInteger(rules.maxLimit) || rules.maxLimit < 1) throw new Error(`${caller}: maxLimit must be a positive integer`);
  const fields: Record<string, readonly WhereOperator[]> = {};
  for (const [field, operators] of Object.entries(rules.fields ?? {})) {
    const kind = meta.fields[field]?.kind;
    if (!kind) throw new Error(`${caller}: unknown field "${field}"`);
    if (meta.restrictedFields.includes(field)) throw new Error(`${caller}: "${field}" is restricted, so queries can't filter by it`);
    const supported = operatorsFor(kind);
    for (const operator of operators) {
      if (!supported.includes(operator)) throw new Error(`${caller}: "${field}" (${kind}) doesn't support "${operator}"`);
    }
    fields[field] = [...operators];
  }
  return { fields, maxLimit: rules.maxLimit };
}
