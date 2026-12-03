import type { FieldConfig, FieldKind, ModelMeta } from "@clientdb/schema";
import type { QueryAlternatives, QueryClause, QueryCondition, WhereOperator } from "./protocol";
import { CoreError } from "./rows";

/**
 * Predicates of `where` (`spec/replica.md` §9): one evaluator for local reads, server queries' local half and
 * the server's SQL, which must agree with it.
 */

export const RANGE_OPERATORS = ["gt", "gte", "lt", "lte"] as const;
export const TEXT_OPERATORS = ["contains", "startsWith", "endsWith"] as const;
export const WHERE_OPERATORS: readonly WhereOperator[] = ["is", "in", ...RANGE_OPERATORS, ...TEXT_OPERATORS];

const TEXT_KINDS: ReadonlySet<FieldKind> = new Set(["id", "string", "uuid", "enum"]);

export function isTextKind(kind: FieldKind): boolean {
  return TEXT_KINDS.has(kind);
}

export function isTextOperator(op: WhereOperator): op is (typeof TEXT_OPERATORS)[number] {
  return (TEXT_OPERATORS as readonly string[]).includes(op);
}

export function isRangeOperator(op: WhereOperator): op is (typeof RANGE_OPERATORS)[number] {
  return (RANGE_OPERATORS as readonly string[]).includes(op);
}

/** The operators a field of this kind supports: none for JSON, equality for booleans, ranges for numbers, everything for text. */
export function operatorsFor(kind: FieldKind): readonly WhereOperator[] {
  if (kind === "json") return [];
  if (kind === "boolean") return ["is", "in"];
  if (TEXT_KINDS.has(kind)) return WHERE_OPERATORS;
  return ["is", "in", ...RANGE_OPERATORS];
}

/** Whether a field of this kind can order a query (every kind but JSON). */
export function isOrderable(kind: FieldKind): boolean {
  return kind !== "json";
}

function isScalarOf(kind: FieldKind, value: unknown): boolean {
  if (kind === "number" || kind === "timestamp") return typeof value === "number" && Number.isFinite(value);
  if (kind === "boolean") return typeof value === "boolean";
  if (kind === "decimal") return typeof value === "string" && Number.isFinite(Number(value));
  return typeof value === "string";
}

/** Whether a write may store `value` in a field: a value of its kind (one of an enum's values), or null when it is nullable. */
export function isWritableValue(config: FieldConfig, value: unknown): boolean {
  if (value === null) return config.nullable;
  if (config.kind === "json") return true;
  if (config.kind === "enum") return config.values!.includes(value as string);
  return isScalarOf(config.kind, value);
}

/** Throws `Validation` unless `value` is a value of the field, or null (`nullable`), for comparisons and cursors. */
export function assertFieldValue(meta: ModelMeta, field: string, value: unknown, nullable: boolean) {
  const kind = meta.fields[field]!.kind;
  if (value === null && nullable) return;
  if (!isScalarOf(kind, value)) throw new CoreError("Validation", `${JSON.stringify(value)} is not a value of ${meta.name}.${field} (${kind})`);
}

/** Throws `Validation` unless the condition names a field of the model, an operator its kind supports, and a fitting value. */
export function validateCondition(meta: ModelMeta, condition: QueryCondition) {
  const { field, op, value, mode } = condition;
  const config = Object.hasOwn(meta.fields, field) ? meta.fields[field] : undefined;
  if (!config) throw new CoreError("Validation", `Unknown field "${field}" on ${meta.name}`);
  if (!WHERE_OPERATORS.includes(op)) throw new CoreError("Validation", `Unknown operator "${op}" on ${meta.name}.${field}`);
  if (!operatorsFor(config.kind).includes(op)) throw new CoreError("Validation", `${meta.name}.${field} (${config.kind}) doesn't support "${op}"`);
  if (mode !== undefined && (mode !== "insensitive" || !isTextOperator(op))) {
    throw new CoreError("Validation", `mode: "insensitive" goes with contains, startsWith and endsWith (on ${meta.name}.${field})`);
  }
  if (op === "in") {
    if (!Array.isArray(value)) throw new CoreError("Validation", `"in" on ${meta.name}.${field} takes a list of values`);
    for (const item of value) assertFieldValue(meta, field, item, true);
  } else if (isTextOperator(op)) {
    if (typeof value !== "string") throw new CoreError("Validation", `"${op}" on ${meta.name}.${field} takes a string`);
  } else assertFieldValue(meta, field, value, op === "is");
}

export function isAlternatives(clause: QueryClause): clause is QueryAlternatives {
  return "or" in clause;
}

/** The conditions of the clauses, those inside alternatives included. */
export function clauseConditions(clauses: readonly QueryClause[]): QueryCondition[] {
  return clauses.flatMap((clause) => (isAlternatives(clause) ? clause.or.flat() : [clause]));
}

/** Throws `Validation` unless the clause is a valid condition, or alternatives (a list of condition lists) of valid ones. */
export function validateClause(meta: ModelMeta, clause: QueryClause) {
  if (typeof clause !== "object" || clause === null) throw new CoreError("Validation", `A where clause on ${meta.name} must be a condition or { or: [...] }`);
  if (!isAlternatives(clause)) return validateCondition(meta, clause);
  if (!Array.isArray(clause.or) || clause.or.some((alternative) => !Array.isArray(alternative))) {
    throw new CoreError("Validation", `"or" on ${meta.name} takes a list of alternatives, each a list of conditions`);
  }
  for (const alternative of clause.or) for (const condition of alternative) validateCondition(meta, condition);
}

/**
 * A `where` object as clauses: `{ email: "ann@example.com" }` (is), `{ role: ["owner", "admin"] }` (in), operators
 * `{ amount: { gte: 10, lt: 100 } }`, `{ email: { contains: "ann", mode: "insensitive" } }`, and alternatives
 * `{ or: [{ email: { contains: "ann" } }, { name: { contains: "ann" } }] }` (one level: no `or` inside an `or`).
 */
export function parseWhere(meta: ModelMeta, where: Readonly<Record<string, unknown>>): QueryClause[] {
  const { or, ...fields } = where;
  const clauses: QueryClause[] = parseFields(meta, fields);
  if (or === undefined) return clauses;
  if (!Array.isArray(or)) throw new CoreError("Validation", `"or" on ${meta.name} takes a list of where objects`);
  const alternatives = or.map((alternative: unknown) => {
    if (typeof alternative !== "object" || alternative === null || Array.isArray(alternative)) throw new CoreError("Validation", `"or" on ${meta.name} takes a list of where objects`);
    if ("or" in alternative) throw new CoreError("Validation", `"or" on ${meta.name} can't hold another "or"`);
    return parseFields(meta, alternative as Readonly<Record<string, unknown>>);
  });
  clauses.push({ or: alternatives });
  return clauses;
}

function parseFields(meta: ModelMeta, where: Readonly<Record<string, unknown>>): QueryCondition[] {
  const conditions: QueryCondition[] = [];
  for (const [field, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) conditions.push({ field, op: "in", value });
    else if (value !== null && typeof value === "object") {
      const { mode, ...operators } = value as Record<string, unknown>;
      const ops = Object.keys(operators);
      if (ops.length === 0) throw new CoreError("Validation", `Empty condition on ${meta.name}.${field}`);
      if (mode !== undefined && !ops.some((op) => isTextOperator(op as WhereOperator))) {
        throw new CoreError("Validation", `mode: "insensitive" goes with contains, startsWith and endsWith (on ${meta.name}.${field})`);
      }
      for (const op of ops) {
        if (operators[op] === undefined) continue;
        const text = isTextOperator(op as WhereOperator);
        conditions.push({ field, op: op as WhereOperator, value: operators[op], ...(text && mode !== undefined ? { mode: mode as "insensitive" } : {}) });
      }
    } else conditions.push({ field, op: "is", value });
  }
  for (const condition of conditions) validateCondition(meta, condition);
  return conditions;
}

/** Orders values of a field: null first, decimals by number, text by UTF-16 code units, numbers and booleans as such. */
export function compareFieldValues(kind: FieldKind | null, a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (kind === "decimal") {
    const difference = Number(a) - Number(b);
    if (difference !== 0 && !Number.isNaN(difference)) return difference < 0 ? -1 : 1;
  }
  return (a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0;
}

function sameValue(kind: FieldKind, a: unknown, b: unknown): boolean {
  if (kind === "decimal" && typeof a === "string" && typeof b === "string") return Number(a) === Number(b);
  return Object.is(a, b);
}

/** The condition as a test of a field value (of a field of `kind`). Null values only pass `is: null` and `in` lists with null. */
export function conditionMatcher(condition: QueryCondition, kind: FieldKind): (value: unknown) => boolean {
  const { op, value: expected } = condition;
  switch (op) {
    case "is":
      if (expected === null) return (value) => value === null || value === undefined;
      return (value) => sameValue(kind, value, expected);
    case "in": {
      const list = expected as readonly unknown[];
      const withNull = list.includes(null);
      if (kind === "decimal") {
        const numbers = new Set(list.filter((item) => item !== null).map(Number));
        return (value) => (value === null || value === undefined ? withNull : numbers.has(Number(value)));
      }
      const set = new Set(list);
      return (value) => (value === null || value === undefined ? withNull : set.has(value));
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return (value) => {
        if (value === null || value === undefined) return false;
        const order = compareFieldValues(kind, value, expected);
        return op === "gt" ? order > 0 : op === "gte" ? order >= 0 : op === "lt" ? order < 0 : order <= 0;
      };
    case "contains":
    case "startsWith":
    case "endsWith": {
      const insensitive = condition.mode === "insensitive";
      const needle = insensitive ? (expected as string).toLowerCase() : (expected as string);
      return (value) => {
        if (typeof value !== "string") return false;
        const text = insensitive ? value.toLowerCase() : value;
        return op === "contains" ? text.includes(needle) : op === "startsWith" ? text.startsWith(needle) : text.endsWith(needle);
      };
    }
  }
}

/** All clauses as one test of a row (field values in schema order): every condition, and one alternative of each `or`. */
export function rowMatcher(meta: ModelMeta, clauses: readonly QueryClause[]): (data: readonly unknown[]) => boolean {
  const conditionTest = (condition: QueryCondition) => {
    const field = meta.fieldIndex[condition.field]!;
    const test = conditionMatcher(condition, meta.fields[condition.field]!.kind);
    return (data: readonly unknown[]) => test(data[field]);
  };
  const tests = clauses.map((clause): ((data: readonly unknown[]) => boolean) => {
    if (!isAlternatives(clause)) return conditionTest(clause);
    const alternatives = clause.or.map((alternative) => alternative.map(conditionTest));
    return (data) => alternatives.some((alternative) => alternative.every((test) => test(data)));
  });
  return (data) => tests.every((test) => test(data));
}
