import { isAlternatives, isTextKind, type QueryClause, type QueryCondition, type QueryCursor, type QueryOrder } from "@clientdb/core";
import type { FieldKind, ModelMeta } from "@clientdb/schema";

/** One page of a server query, as the tables run it: conditions, order, the position to continue after, and a row limit. */
export interface TableQuery {
  readonly where: readonly QueryClause[];
  readonly orderBy: QueryOrder | null;
  readonly after: QueryCursor | null;
  readonly limit: number;
}

/** How a table backend names a field in SQL and converts a value into a parameter for it. */
export interface QueryColumns {
  readonly meta: ModelMeta;
  /** The field's value in SQL. */
  column(field: string): string;
  /** SQL type that parameters for the field are cast to. */
  type(field: string): string;
  /** A value as the parameter for the field. */
  value(field: string, value: unknown): unknown;
}

/** `%`, `_` and the escape character match themselves in a LIKE pattern with `ESCAPE '\'`. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function likePattern(op: "contains" | "startsWith" | "endsWith", text: string): string {
  const escaped = escapeLike(text);
  return op === "contains" ? `%${escaped}%` : op === "startsWith" ? `${escaped}%` : `%${escaped}`;
}

/**
 * The query's WHERE conditions and ORDER BY, matching the client's evaluator (`rowMatcher`, `compareFieldValues`):
 * text compares and orders by code point (`COLLATE "C"`), nulls come first ascending, ties go by id; insensitive
 * text operators lowercase both sides (ASCII agrees exactly; other letters follow the database's `lower()`).
 */
export function compileQuery(columns: QueryColumns, query: TableQuery, params: unknown[]): { where: string[]; orderBy: string } {
  const { meta } = columns;
  const kindOf = (field: string): FieldKind => meta.fields[field]!.kind;
  const parameter = (field: string, value: unknown) => `$${params.push(columns.value(field, value))}::${columns.type(field)}`;
  /** The field as it compares and orders: text by code point, other kinds natively. */
  const ordered = (field: string) => (isTextKind(kindOf(field)) ? `(${columns.column(field)})::text COLLATE "C"` : columns.column(field));
  const orderedParameter = (field: string, value: unknown) => (isTextKind(kindOf(field)) ? `$${params.push(String(value))}::text COLLATE "C"` : parameter(field, value));

  const conditionSql = (condition: QueryCondition): string => {
    const { field, op, value } = condition;
    const column = columns.column(field);
    switch (op) {
      case "is":
        return value === null ? `${column} IS NULL` : `${column} = ${parameter(field, value)}`;
      case "in": {
        const values = value as readonly unknown[];
        const present = values.filter((item) => item !== null);
        const parts = present.length ? [`${column} = ANY($${params.push(present.map((item) => columns.value(field, item)))}::${columns.type(field)}[])`] : [];
        if (present.length < values.length) parts.push(`${column} IS NULL`);
        return parts.length ? `(${parts.join(" OR ")})` : "FALSE";
      }
      case "gt":
      case "gte":
      case "lt":
      case "lte": {
        const operator = op === "gt" ? ">" : op === "gte" ? ">=" : op === "lt" ? "<" : "<=";
        return `${ordered(field)} ${operator} ${orderedParameter(field, value)}`;
      }
      default: {
        const insensitive = condition.mode === "insensitive";
        const text = insensitive ? String(value).toLowerCase() : String(value);
        const subject = insensitive ? `lower((${column})::text)` : `(${column})::text`;
        return `${subject} LIKE $${params.push(likePattern(op, text))} ESCAPE '\\'`;
      }
    }
  };
  const where: string[] = [];
  for (const clause of query.where) {
    if (!isAlternatives(clause)) where.push(conditionSql(clause));
    else if (clause.or.length === 0) where.push("FALSE");
    else where.push(`(${clause.or.map((alternative) => (alternative.length ? `(${alternative.map(conditionSql).join(" AND ")})` : "TRUE")).join(" OR ")})`);
  }

  const id = ordered("id");
  if (!query.orderBy) {
    if (query.after) where.push(`${id} > ${orderedParameter("id", query.after.id)}`);
    return { where, orderBy: `${id} ASC` };
  }
  const [field, direction] = query.orderBy;
  const value = ordered(field);
  const column = columns.column(field);
  if (query.after) {
    const after = query.after;
    const afterId = () => `${id} > ${orderedParameter("id", after.id)}`;
    if (direction === "asc") {
      where.push(after.value === null ? `((${column} IS NULL AND ${afterId()}) OR ${column} IS NOT NULL)` : `(${value} > ${orderedParameter(field, after.value)} OR (${value} = ${orderedParameter(field, after.value)} AND ${afterId()}))`);
    } else {
      where.push(after.value === null ? `(${column} IS NULL AND ${afterId()})` : `(${value} < ${orderedParameter(field, after.value)} OR (${value} = ${orderedParameter(field, after.value)} AND ${afterId()}) OR ${column} IS NULL)`);
    }
  }
  return { where, orderBy: `${value} ${direction === "asc" ? "ASC NULLS FIRST" : "DESC NULLS LAST"}, ${id} ASC` };
}
