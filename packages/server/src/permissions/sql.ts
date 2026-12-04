import type { AccessPlan, Atom, Cond, Term, TokenRef } from "@clientdb/core";
import type { ModelSql, Tables } from "../pg/tables";

/**
 * The access plan as SQL predicates (`spec/sync-architecture.md` §5): the read path (loads, bootstraps, queries,
 * revalidation) selects exactly the rows `evaluateRows` would make visible to a viewer with these tokens. Token atoms
 * become `column = ANY($values)` with the values of the viewer's tokens of that kind; edges `EXISTS` on the parent's
 * predicate; an edge to the model itself a recursive CTE (the least fixpoint). An edge cycle through other models is
 * cut where it comes back to a model on the path (rows readable only around such a cycle read as unreadable).
 */
export interface PredicateContext {
  readonly params: unknown[];
  readonly tokens: ReadonlySet<string>;
  readonly viewerId: string | null;
  readonly tenantId: string;
}

let aliases = 0;

export class PredicateCompiler {
  /** Token values per kind, per token set (a request's context compiles many predicates over the same tokens). */
  private readonly byKind = new WeakMap<ReadonlySet<string>, Map<string, string[]>>();

  constructor(
    private readonly plan: AccessPlan,
    private readonly tables: Tables,
  ) {}

  /** Whether clients read the model (it has a read rule). */
  syncs(model: string): boolean {
    return Object.hasOwn(this.plan.models, model);
  }

  /** The tenant condition on `alias` (engine-owned tables hold every tenant's rows). */
  tenant(sql: ModelSql, alias: string, context: PredicateContext): string {
    return sql.tenanted ? `${alias}.tenant_id = $${context.params.push(context.tenantId)}` : "TRUE";
  }

  /** Rows of `model` (as `alias`) the viewer reads. */
  readable(model: string, alias: string, context: PredicateContext): string {
    return this.modelPredicate(model, alias, context, [model], null);
  }

  /** Whether the viewer reads the restricted `field` of a readable row. */
  fieldReadable(model: string, field: string, alias: string, context: PredicateContext): string {
    const terms = this.plan.models[model]?.fields[field] ?? [];
    return this.terms(model, terms, alias, context, [model], null);
  }

  /**
   * Readable rows whose effective tokens include `token` (`effectiveTokens`): reached through a term naming it, or
   * through edges from such a row, or whose restricted field it may reveal. With `held` (the tokens the client held
   * before it gained `token`), only what it doesn't hold yet: rows, or a restricted field, unreadable with the tokens
   * both the client held and the viewer has now (a session may have changed tokens the client doesn't know of yet).
   */
  tokenScope(model: string, alias: string, token: string, context: PredicateContext, held: ReadonlySet<string> | null = null): string {
    const fieldTerms = Object.values(this.plan.models[model]?.fields ?? {});
    const fields = fieldTerms.map((terms) => this.terms(model, terms, alias, context, [model], token));
    const scoped = `(${this.readable(model, alias, context)}) AND (${[this.modelPredicate(model, alias, context, [model], token), ...fields].join(" OR ")})`;
    if (!held) return scoped;
    const before: PredicateContext = { ...context, tokens: new Set([...context.tokens].filter((viewerToken) => viewerToken !== token && held.has(viewerToken))) };
    // A null column makes a predicate null: NOT of it must still hold.
    const revealed = fieldTerms.map((terms) => `(COALESCE(${this.terms(model, terms, alias, context, [model], null)}, FALSE) AND NOT COALESCE(${this.terms(model, terms, alias, before, [model], null)}, FALSE))`);
    return `${scoped} AND (${[`NOT COALESCE(${this.readable(model, alias, before)}, FALSE)`, ...revealed].join(" OR ")})`;
  }

  private tokenValues(tokens: ReadonlySet<string>, kind: string): string[] {
    let byKind = this.byKind.get(tokens);
    if (!byKind) {
      byKind = new Map();
      for (const held of tokens) {
        const bar = held.lastIndexOf("|");
        if (bar < 0) continue;
        const name = held.slice(0, bar);
        const values = byKind.get(name) ?? [];
        values.push(held.slice(bar + 1));
        byKind.set(name, values);
      }
      this.byKind.set(tokens, byKind);
    }
    return byKind.get(kind) ?? [];
  }

  /**
   * `scope`: instead of the viewer's tokens, whether the row's effective tokens include this one (see `tokenScope`):
   * terms with a token atom hold when their local conditions do and the atom names it; terms through edges when the
   * parent is in scope.
   */
  private modelPredicate(model: string, alias: string, context: PredicateContext, path: readonly string[], scope: string | null): string {
    const terms = this.plan.models[model]?.read ?? [];
    const self = terms.filter((term) => term.atoms.some((atom) => atom.type === "edge" && atom.model === model));
    if (self.length === 0) return this.terms(model, terms, alias, context, path, scope);
    // Reachable from a row passing a term without the self-edge, down self-edges whose terms hold.
    const sql = this.tables.sql(model);
    const root = `r${++aliases}`;
    const child = `c${++aliases}`;
    const rest = terms.filter((term) => !self.includes(term));
    const step = self.map((term) => {
      const edge = term.atoms.find((atom): atom is Extract<Atom, { type: "edge" }> => atom.type === "edge" && atom.model === model)!;
      const others = { ...term, atoms: term.atoms.filter((atom) => atom !== edge && !(atom.type === "parent" && atom.relation === edge.relation)) };
      const parentConditions = term.atoms.filter((atom): atom is Extract<Atom, { type: "parent" }> => atom.type === "parent" && atom.relation === edge.relation);
      const parentSql = parentConditions.map((atom) => this.condition(atom.condition, sql, "reach_row", context)).join(" AND ");
      // In a token's scope, a row is in when its parent is and its own conditions hold (`effectiveTokens`).
      const holds = scope === null ? this.term(model, others, child, context, path, null) : this.localConditions(others, sql, child, context);
      return `((${sql.column(edge.column, child)})::text = reach.id AND ${holds}${parentSql ? ` AND EXISTS (SELECT 1 FROM ${sql.table} reach_row WHERE ${sql.idEquals("reach_row", "reach.id")} AND ${this.tenant(sql, "reach_row", context)} AND ${parentSql})` : ""})`;
    });
    const typed = `${sql.id(root)}`;
    return `${sql.id(alias)} IN (WITH RECURSIVE reach(id) AS (SELECT ${typed} FROM ${sql.table} ${root} WHERE ${this.tenant(sql, root, context)} AND (${this.terms(model, rest, root, context, path, scope)})
      UNION SELECT ${sql.id(child)} FROM ${sql.table} ${child} JOIN reach ON ${step.length ? step.join(" OR ") : "FALSE"} WHERE ${this.tenant(sql, child, context)}) SELECT id FROM reach)`;
  }

  private localConditions(term: Term, sql: ModelSql, alias: string, context: PredicateContext): string {
    const parts = term.atoms.filter((atom): atom is Extract<Atom, { type: "local" }> => atom.type === "local").map((atom) => this.condition(atom.condition, sql, alias, context));
    return parts.length ? parts.join(" AND ") : "TRUE";
  }

  private terms(model: string, terms: readonly Term[], alias: string, context: PredicateContext, path: readonly string[], scope: string | null): string {
    if (terms.length === 0) return "FALSE";
    return terms.map((term) => `(${this.term(model, term, alias, context, path, scope)})`).join(" OR ");
  }

  private term(model: string, term: Term, alias: string, context: PredicateContext, path: readonly string[], scope: string | null): string {
    if (scope !== null) return this.scopedTerm(model, term, alias, context, path, scope);
    const sql = this.tables.sql(model);
    const parts: string[] = [];
    for (const atom of term.atoms) {
      switch (atom.type) {
        case "local":
          parts.push(this.condition(atom.condition, sql, alias, context));
          break;
        case "deny":
          parts.push(`NOT COALESCE(${this.tokenRef(atom.token, sql, alias, context.tokens, context)}, FALSE)`);
          break;
        case "edge": {
          if (path.includes(atom.model)) {
            parts.push("FALSE");
            break;
          }
          parts.push(this.parentHolds(model, term, atom, alias, context, path, null));
          break;
        }
        case "parent":
          // With its edge (the compiler requires one in the term).
          break;
        default:
          parts.push(this.tokenRef(atom as TokenRef | Extract<Atom, { type: "public" | "authenticated" }>, sql, alias, context.tokens, context));
      }
    }
    return parts.length ? parts.join(" AND ") : "TRUE";
  }

  /**
   * A term in a token's scope: its local conditions hold, and one of its token atoms names the token or one of its
   * parents is in scope. Wider than `effectiveTokens` for terms with several token atoms (gaining any of them can make
   * the row readable); `tokenScope` intersects it with what the viewer reads.
   */
  private scopedTerm(model: string, term: Term, alias: string, context: PredicateContext, path: readonly string[], scope: string): string {
    const sql = this.tables.sql(model);
    const ways: string[] = [];
    for (const atom of term.atoms) {
      if (isTokenAtom(atom)) ways.push(this.namesToken(atom, sql, alias, scope, context));
      else if (atom.type === "edge" && !path.includes(atom.model)) ways.push(this.parentHolds(model, term, atom, alias, context, path, scope));
    }
    return ways.length ? `${this.localConditions(term, sql, alias, context)} AND (${ways.join(" OR ")})` : "FALSE";
  }

  private parentHolds(model: string, term: Term, atom: Extract<Atom, { type: "edge" }>, alias: string, context: PredicateContext, path: readonly string[], scope: string | null): string {
    const sql = this.tables.sql(model);
    const parent = this.tables.sql(atom.model);
    const p = `p${++aliases}`;
    const conditions = term.atoms
      .filter((other): other is Extract<Atom, { type: "parent" }> => other.type === "parent" && other.relation === atom.relation)
      .map((other) => this.condition(other.condition, parent, p, context));
    return `EXISTS (SELECT 1 FROM ${parent.table} ${p} WHERE ${parent.idEquals(p, `(${sql.column(atom.column, alias)})::text`)} AND ${this.tenant(parent, p, context)} AND (${this.modelPredicate(atom.model, p, context, [...path, atom.model], scope)})${conditions.map((condition) => ` AND ${condition}`).join("")})`;
  }

  /** Whether the atom names exactly `token` for the row. */
  private namesToken(atom: Atom, sql: ModelSql, alias: string, token: string, context: PredicateContext): string {
    const bar = token.lastIndexOf("|");
    const kind = token.slice(0, bar);
    const value = token.slice(bar + 1);
    switch (atom.type) {
      case "token":
      case "fkToken":
        return atom.kind === kind ? `(${sql.column(atom.column, alias)})::text = $${context.params.push(value)}` : "FALSE";
      case "id":
        return atom.kind === kind ? `${sql.id(alias)} = $${context.params.push(value)}` : "FALSE";
      case "global":
        return token === `${atom.kind}|*` ? "TRUE" : "FALSE";
      case "claim":
        return token === `claim:${atom.name}|*` ? "TRUE" : "FALSE";
      case "public":
        return token === "public|*" ? "TRUE" : "FALSE";
      case "authenticated":
        return token === "authenticated|*" ? "TRUE" : "FALSE";
      default:
        return "FALSE";
    }
  }

  private tokenRef(atom: TokenRef | Extract<Atom, { type: "public" | "authenticated" }>, sql: ModelSql, alias: string, tokens: ReadonlySet<string>, context: PredicateContext): string {
    switch (atom.type) {
      case "token":
      case "fkToken": {
        const values = this.tokenValues(tokens, atom.kind);
        if (values.length === 0) return "FALSE";
        return `${sql.column(atom.column, alias)} = ANY($${context.params.push(values.map((value) => sql.value(atom.column, value)))}::${sql.type(atom.column)}[])`;
      }
      case "id": {
        const values = this.tokenValues(tokens, atom.kind);
        if (values.length === 0) return "FALSE";
        return `${sql.id(alias)} = ANY($${context.params.push(values)}::text[])`;
      }
      case "global":
        return tokens.has(`${atom.kind}|*`) ? "TRUE" : "FALSE";
      case "claim":
        return tokens.has(`claim:${atom.name}|*`) ? "TRUE" : "FALSE";
      case "public":
        return tokens.has("public|*") ? "TRUE" : "FALSE";
      case "authenticated":
        return tokens.has("authenticated|*") ? "TRUE" : "FALSE";
    }
  }

  /** A condition over one row's columns (`conditionHolds`): values compare by equality, null equal to null. */
  condition(condition: Cond, sql: ModelSql, alias: string, context: PredicateContext): string {
    switch (condition.type) {
      case "and":
        return condition.items.length ? `(${condition.items.map((item) => this.condition(item, sql, alias, context)).join(" AND ")})` : "TRUE";
      case "or":
        return condition.items.length ? `(${condition.items.map((item) => this.condition(item, sql, alias, context)).join(" OR ")})` : "FALSE";
      case "eq":
      case "ne": {
        const column = sql.column(condition.field, alias);
        const value = condition.value;
        let equal: string;
        if (value !== null && typeof value === "object") {
          if (context.viewerId === null) return "FALSE";
          equal = `COALESCE((${column})::text = $${context.params.push(context.viewerId)}, FALSE)`;
        } else if (value === null) equal = `${column} IS NULL`;
        else equal = `COALESCE(${column} = $${context.params.push(sql.value(condition.field, value))}::${sql.type(condition.field)}, FALSE)`;
        return condition.type === "eq" ? equal : `NOT ${equal}`;
      }
      case "in":
      case "nin": {
        const column = sql.column(condition.field, alias);
        const present = condition.values.filter((value) => value !== null);
        const parts = present.length ? [`COALESCE(${column} = ANY($${context.params.push(present.map((value) => sql.value(condition.field, value)))}::${sql.type(condition.field)}[]), FALSE)`] : [];
        if (present.length < condition.values.length) parts.push(`${column} IS NULL`);
        const holds = parts.length ? `(${parts.join(" OR ")})` : "FALSE";
        return condition.type === "in" ? holds : `NOT ${holds}`;
      }
    }
  }
}

export function isTokenAtom(atom: Atom): boolean {
  return atom.type === "token" || atom.type === "id" || atom.type === "fkToken" || atom.type === "global" || atom.type === "claim" || atom.type === "public" || atom.type === "authenticated";
}
