import { accessPlan, claimKind, claimToken, sessionTokens, token, type AccessPlan, type Atom, type Cond, type ModelAccess, type Scalar, type SessionClaims, type Term, type TokenRef } from "@clientdb/core";
import { stableStringify, type AnySchema } from "@clientdb/schema";
import { RuleInterpreter, type DataAccess, type RowObject } from "./interpret";
import type { Expr, PathRef, Permissions, Value } from "./ir";

/**
 * Compiles read and field read rules into the access plan (`@clientdb/core` `AccessPlan`): disjunctive normal form
 * with `$.canRead` kept as an edge to the parent, and viewer-side kinds (memberships, `defineRule` groups, explicit
 * groups, conditions on the viewer's row) whose tokens the server computes per viewer with `viewerTokens`.
 */
/**
 * A membership row's field compared with a session claim (`membership.teamId.is($.claims.currentTeam)`): the token
 * the row gives holds only in sessions whose claim has the field's value.
 */
export interface ClaimFilter {
  readonly field: string;
  readonly claim: string;
}

/** Where a viewer-side kind's tokens come from. */
export type ViewerKindAnchor =
  /** `${kind}|*` when the viewer's own row passes `viewerFilter`. */
  | { readonly t: "viewer" }
  /** The anchors `definePermissions(…, { groups })[name].members(viewer)` returns. */
  | { readonly t: "explicit"; readonly name: string }
  /**
   * `${kind}|${row[fk]}` for every `source` row whose `viewerField` is the viewer and that passes `filter`; with
   * `claims`, only in sessions holding the claims' values of the row.
   */
  | { readonly t: "members"; readonly source: string; readonly fk: string; readonly viewerField: string; readonly filter: Expr | null; readonly claims?: readonly ClaimFilter[] }
  /**
   * `${kind}|${row[fk]}` for every `source` row passing `filter` whose `via` column (or id) names a token of kind
   * `inner` the viewer holds: the viewer reaches the anchor through a membership it shares (teammates). With
   * `claims`, only in sessions holding the claims' values of the source row.
   */
  | { readonly t: "composed"; readonly source: string; readonly fk: string; readonly via: string; readonly inner: string; readonly filter: Expr | null; readonly claims?: readonly ClaimFilter[] };

export interface ViewerKind {
  readonly id: string;
  readonly anchor: ViewerKindAnchor;
  /** A condition on the viewer's own row that must also hold (e.g. `status = active`). */
  readonly viewerFilter: Expr | null;
}

export class AccessCompileError extends Error {}

/** Rows of `model` that grant the viewer in `viewerField` tokens: a change to `fields` recomputes them. */
export interface MembershipSource {
  readonly model: string;
  readonly viewerField: string;
  readonly fields: ReadonlySet<string>;
}

export interface CompiledAccess {
  readonly plan: AccessPlan;
  /** Viewer-side kinds by id: a viewer holding `${id}|${anchor}` reads rows naming that token. */
  readonly kinds: ReadonlyMap<string, ViewerKind>;
  /** Rows that grant viewer-side tokens: a change to `fields` recomputes the tokens of the viewer in `viewerField`. */
  readonly membershipSources: readonly MembershipSource[];
  /** Viewer-row fields that viewer-side kinds read. */
  readonly viewerFields: ReadonlySet<string>;
  /** Some read rule lets signed-out viewers read rows (`$.public`). */
  readonly usesPublic: boolean;
}

/** Token kinds the plan reserves; viewer-side kinds can't take these names. */
const RESERVED_KINDS = new Set(["user", "public", "authenticated"]);

interface Literal {
  readonly expr: Expr;
  /** `$.named` / `defineRule` names around the literal, outermost first. */
  readonly names: readonly string[];
  /** The outermost branch label or name, for the term's name. */
  readonly branch: string | null;
}

const TRUE: Expr = { t: "true" };

function and(items: readonly Expr[]): Expr {
  const kept = items.filter((item) => item.t !== "true");
  if (kept.length === 0) return TRUE;
  return kept.length === 1 ? kept[0]! : { t: "and", items: kept };
}

function hasViewer(expr: Expr): boolean {
  switch (expr.t) {
    case "cmp":
      return expr.ref.root === "viewer" || (!Array.isArray(expr.value) && (expr.value as Value).t === "viewerId");
    case "and":
    case "or":
      return expr.items.some(hasViewer);
    case "not":
    case "named":
    case "label":
      return hasViewer(expr.item);
    case "some":
      return hasViewer(expr.where);
    case "explicit":
    case "claim":
    case "authenticated":
      return true;
    default:
      return false;
  }
}

function isViewerId(value: Value | readonly unknown[]): boolean {
  return !Array.isArray(value) && (value as Value).t === "viewerId";
}

/** The claim a comparison's value names (`$.claims.currentTeam`), or null. */
function claimOf(value: Value | readonly unknown[]): string | null {
  return !Array.isArray(value) && (value as Value).t === "claim" ? (value as Extract<Value, { t: "claim" }>).name : null;
}

function namedWrap(literal: Literal): Expr {
  return literal.names.reduceRight<Expr>((item, name) => ({ t: "named", name, item }), literal.expr);
}

class PlanCompiler {
  private readonly kinds = new Map<string, { kind: ViewerKind; structure: string }>();
  /** A rule name → the provisional kind id of each access path it names (see `finishNames`). */
  private readonly named = new Map<string, Map<string, string>>();
  private readonly membership = new Map<string, MembershipSource>();
  private readonly viewerFields = new Set<string>();

  constructor(
    private readonly schema: AnySchema,
    private readonly permissions: Permissions<any>,
  ) {}

  compile(): CompiledAccess {
    const models: Record<string, ModelAccess> = {};
    for (const [model, meta] of Object.entries(this.schema.meta)) {
      const rule = this.permissions.read[model];
      if (!rule || meta.serverOnly) continue;
      const read = this.compileRule(model, rule, `read rule of "${model}"`, true);
      const fields = Object.fromEntries(
        Object.entries(this.permissions.fieldRead[model] ?? {}).map(([field, fieldRule]) => [field, this.compileRule(model, fieldRule, `field rule of "${model}.${field}"`, false)]),
      );
      models[model] = { read, fields };
    }
    const renamed = this.finishNames();
    const rename = (kind: string) => renamed.get(kind) ?? kind;
    const renameRef = (ref: TokenRef): TokenRef => (ref.t === "claim" ? ref : { ...ref, kind: rename(ref.kind) });
    const renameTerm = (term: Term): Term => ({
      ...term,
      atoms: term.atoms.map((atom): Atom => (atom.t === "deny" ? { ...atom, token: renameRef(atom.token) } : atom.t === "token" || atom.t === "id" || atom.t === "fkToken" || atom.t === "global" ? renameRef(atom) : atom)),
    });
    const final = Object.fromEntries(
      Object.entries(models).map(([model, access]) => [
        model,
        { read: access.read.map(renameTerm), fields: Object.fromEntries(Object.entries(access.fields).map(([field, terms]) => [field, terms.map(renameTerm)])) },
      ]),
    );
    const kinds = new Map<string, ViewerKind>();
    for (const { kind } of this.kinds.values()) {
      const anchor = kind.anchor.t === "composed" ? { ...kind.anchor, inner: rename(kind.anchor.inner) } : kind.anchor;
      kinds.set(rename(kind.id), { ...kind, id: rename(kind.id), anchor });
    }
    const usesPublic = Object.values(final).some((access) => access.read.some((term) => term.atoms.some((atom) => atom.t === "public")));
    return { plan: accessPlan(final), kinds, membershipSources: [...this.membership.values()], viewerFields: this.viewerFields, usesPublic };
  }

  private targetOf(model: string, rels: readonly string[]): string {
    let current = model;
    for (const rel of rels) {
      const relation = this.schema.meta[current]!.forward[rel];
      if (!relation) throw new AccessCompileError(`Unknown relation "${rel}" on ${current}`);
      current = relation.target;
    }
    return current;
  }

  private compileRule(model: string, rule: Expr, label: string, isReadRule: boolean): Term[] {
    const terms: Term[] = [];
    const seen = new Set<string>();
    for (const conjunct of this.dnf(rule, false, [], null, model, label, isReadRule)) {
      const term = this.term(model, conjunct, label);
      if (!term) continue;
      const key = stableStringify(term.atoms);
      if (seen.has(key)) continue;
      seen.add(key);
      terms.push(term);
    }
    return terms;
  }

  /** Negation normal form + disjunctive normal form, keeping `canRead` as a literal. */
  private dnf(expr: Expr, negated: boolean, names: readonly string[], branch: string | null, model: string, label: string, isReadRule: boolean): Literal[][] {
    const recurse = (item: Expr, itemNegated = negated, itemNames = names, itemBranch = branch) => this.dnf(item, itemNegated, itemNames, itemBranch, model, label, isReadRule);
    const literal = (item: Expr): Literal[][] => [[{ expr: item, names, branch }]];
    switch (expr.t) {
      case "true":
        return negated ? [] : [[]];
      case "false":
        return negated ? [[]] : [];
      case "public":
      case "authenticated":
        if (negated) throw notError(label, expr);
        return literal(expr);
      case "named":
        return recurse(expr.item, negated, [...names, expr.name], branch ?? expr.name);
      case "label":
        return recurse(expr.item, negated, names, branch ?? expr.name);
      case "not":
        return recurse(expr.item, !negated);
      case "and":
      case "or": {
        const isAnd = (expr.t === "and") !== negated;
        const parts = expr.items.map((item) => recurse(item));
        if (!isAnd) return parts.flat();
        return parts.reduce<Literal[][]>((acc, part) => acc.flatMap((left) => part.map((right) => [...left, ...right])), [[]]);
      }
      case "cmp": {
        if (!negated) return literal(expr);
        const flipped = { eq: "ne", ne: "eq", in: "nin", nin: "in" } as const;
        return literal({ ...expr, op: flipped[expr.op] });
      }
      case "some": {
        if (negated) return literal({ t: "not", item: expr });
        if (!hasViewer(expr.where)) return literal(expr);
        // ∃(A ∨ B) = ∃A ∨ ∃B, so every membership literal has a single-conjunct `where`.
        return this.dnf(expr.where, false, [], null, this.schema.meta[this.targetOf(model, expr.rels)]!.inverse[expr.inverse]!.source, label, false).map((conjunct) => [
          { expr: { ...expr, where: and(conjunct.map(namedWrap)) }, names, branch },
        ]);
      }
      case "canRead":
        if (negated) throw notError(label, expr);
        if (expr.rels.length === 0) {
          if (isReadRule) throw new AccessCompileError(`${label}: $.canRead(row) inside the row's own read rule refers to itself; remove it`);
          const own = this.permissions.read[model];
          return own ? recurse(own) : [];
        }
        return literal(expr);
      case "explicit":
      case "claim":
        return literal(negated ? { t: "not", item: expr } : expr);
    }
  }

  /** One term from a conjunct of literals, or null when it can never hold. */
  private term(model: string, conjunct: readonly Literal[], label: string): Term | null {
    const meta = this.schema.meta[model]!;
    const atoms: Atom[] = [];
    const viewerFilters: Expr[] = [];
    const parents: { relation: string; expr: Extract<Expr, { t: "cmp" }>; atom: Atom; names: readonly string[] }[] = [];
    let positive = false;
    let denies = false;

    for (const literal of conjunct) {
      const expr = literal.expr;
      switch (expr.t) {
        case "public":
        case "authenticated":
          atoms.push({ t: expr.t });
          positive = true;
          break;
        case "claim":
          atoms.push({ t: "claim", name: expr.name });
          positive = true;
          break;
        case "explicit":
          atoms.push(this.explicit(model, expr, label));
          positive = true;
          break;
        case "some": {
          const membership = this.membershipAtom(model, expr, literal.names, label, viewerFilters);
          if (!membership) return null;
          atoms.push(membership);
          positive = true;
          break;
        }
        case "not": {
          const item = expr.item;
          let denied: TokenRef | null;
          if (item.t === "claim") denied = { t: "claim", name: item.name };
          else if (item.t === "explicit") denied = this.explicit(model, item, label);
          else if (item.t === "some" && hasViewer(item.where)) {
            const filters: Expr[] = [];
            const conjuncts = this.dnf(item.where, false, [], null, this.schema.meta[this.targetOf(model, item.rels)]!.inverse[item.inverse]!.source, label, false);
            if (conjuncts.length !== 1) throw new AccessCompileError(`${label}: a negated membership (${describe(expr)}) must have a single condition per membership row; split it into one $.not per condition`);
            denied = this.membershipAtom(model, { ...item, where: and(conjuncts[0]!.map(namedWrap)) }, literal.names, label, filters);
            if (filters.length) throw new AccessCompileError(`${label}: a negated membership can't also test the viewer's row (${describe(expr)}); move the viewer condition out of $.not`);
          } else throw notError(label, item);
          if (denied) atoms.push({ t: "deny", token: denied });
          denies = true;
          break;
        }
        case "canRead": {
          if (expr.rels.length > 1) {
            const via = this.targetOf(model, expr.rels.slice(0, 1));
            throw new AccessCompileError(
              `${label}: $.canRead(row.${expr.rels.join(".")}) reads through ${expr.rels.length} relations; an edge is one hop. Use $.canRead(row.${expr.rels[0]}) and give "${via}" a read rule that reads ${expr.rels.slice(1).map((rel) => `.${rel}`).join("")} ($.canRead(${via}.${expr.rels[1]}))`,
            );
          }
          const relation = meta.forward[expr.rels[0]!];
          if (!relation) throw new AccessCompileError(`Unknown relation "${expr.rels[0]}" on ${model}`);
          atoms.push({ t: "edge", relation: relation.name, column: relation.fk, model: relation.target });
          break;
        }
        case "cmp": {
          if (expr.ref.root === "viewer") {
            if (expr.ref.rels.length) throw new AccessCompileError(`${label}: conditions on the viewer must use the viewer's own fields (${describe(expr)})`);
            if (isViewerId(expr.value) || claimOf(expr.value) !== null) throw new AccessCompileError(`${label}: compare viewer fields to literals only (${describe(expr)})`);
            viewerFilters.push(expr);
            this.viewerFields.add(expr.ref.field);
            break;
          }
          const ref = this.ownRef(model, expr.ref);
          const claim = claimOf(expr.value);
          if (claim !== null) {
            if (ref.rels.length) {
              throw new AccessCompileError(
                `${label}: ${describe(expr)} compares a related row's field with a claim; compare the claim with a column of the row itself, such as its foreign key (row.${this.schema.meta[model]!.forward[ref.rels[0]!]?.fk ?? "parentId"}), or put the comparison in "${this.targetOf(model, ref.rels.slice(0, 1))}"'s rule and use $.canRead(row.${ref.rels[0]})`,
              );
            }
            this.checkUnrestricted(model, ref.field, label, expr);
            const named: TokenRef = { t: "token", kind: this.valuedClaim(claim, label, expr), column: ref.field };
            if (expr.op === "eq") {
              atoms.push(named);
              positive = true;
            } else {
              atoms.push({ t: "deny", token: named });
              denies = true;
            }
            break;
          }
          if (ref.rels.length > 1) {
            throw new AccessCompileError(
              `${label}: row.${[...ref.rels, ref.field].join(".")} reads past the row's parent; a condition may read the row's own columns or its parent's (row.${ref.rels[0]}.field with $.canRead(row.${ref.rels[0]}) in the same branch). Give "${this.targetOf(model, ref.rels.slice(0, 1))}" a rule for the rest and use $.canRead(row.${ref.rels[0]})`,
            );
          }
          if (ref.rels.length === 1) {
            const target = this.targetOf(model, ref.rels);
            this.checkUnrestricted(target, ref.field, label, expr);
            const relation = meta.forward[ref.rels[0]!]!;
            const atom: Atom = { t: "parent", relation: relation.name, column: relation.fk, model: relation.target, condition: this.condition(expr, ref.field, label) };
            atoms.push(atom);
            parents.push({ relation: relation.name, expr, atom, names: literal.names });
            break;
          }
          this.checkUnrestricted(model, ref.field, label, expr);
          if (expr.op === "eq" && isViewerId(expr.value)) {
            atoms.push({ t: "token", kind: "user", column: ref.field });
            positive = true;
          } else {
            atoms.push({ t: "local", condition: this.condition(expr, ref.field, label) });
            if (isViewerId(expr.value)) positive = true;
          }
          break;
        }
        default:
          throw new AccessCompileError(`${label}: unsupported expression ${describe(expr)}`);
      }
    }

    for (const parent of parents) {
      if (atoms.some((atom) => atom.t === "edge" && atom.relation === parent.relation)) continue;
      if (parent.expr.op === "eq" && isViewerId(parent.expr.value)) {
        // `row.team.ownerId.is($.viewer.id)` without canRead(row.team): the viewer holds the ids of the teams it owns.
        atoms[atoms.indexOf(parent.atom)] = this.parentViewerAtom(model, parent.relation, this.ownRef(model, parent.expr.ref).field, parent.names);
        positive = true;
        continue;
      }
      throw new AccessCompileError(
        `${label}: ${describe(parent.expr)} reads the parent "${parent.relation}" without $.canRead(row.${parent.relation}) in the same branch; the client checks it against its copy of the parent, so add it: $.and($.canRead(row.${parent.relation}), …)`,
      );
    }
    if (viewerFilters.length) {
      const filter = and(viewerFilters);
      const id = `viewer[${describe(filter)}]`;
      atoms.push({ t: "global", kind: this.registerKind({ id, anchor: { t: "viewer" }, viewerFilter: filter }, id, null) });
      positive = true;
    }
    const edges = atoms.some((atom) => atom.t === "edge");
    if (!positive && !edges) {
      // A deny alone reads like "every signed-in viewer but": sessions only gain rows through what they hold.
      if (denies) atoms.push({ t: "authenticated" });
      else {
        const branch = conjunct.length ? describe(and(conjunct.map((literal) => literal.expr))) : "true";
        throw new AccessCompileError(
          `${label} has no viewer condition (${branch}), so every signed-in user could read it. Wrap it in and(authenticated, …) if that's intended, or use public to include anonymous sessions`,
        );
      }
    }
    const atomKeys = new Set<string>();
    const unique = atoms.filter((atom) => {
      const key = stableStringify(atom);
      if (atomKeys.has(key)) return false;
      atomKeys.add(key);
      return true;
    });
    const name = conjunct.find((literal) => literal.branch !== null)?.branch;
    return name ? { atoms: unique, name } : { atoms: unique };
  }

  /** The token kind of a claim with values; a yes-or-no claim is a condition, not a value. */
  private valuedClaim(name: string, label: string, expr: Expr): string {
    const declared = this.schema.claims?.[name];
    if (!declared) throw new AccessCompileError(`${label}: ${describe(expr)} names the claim "${name}", which the schema doesn't declare`);
    if (declared.kind === "boolean") throw new AccessCompileError(`${label}: ${describe(expr)} compares with the yes-or-no claim "${name}"; use it as a condition ($.claims.${name})`);
    return claimKind(name);
  }

  /**
   * A membership row's field compared with a claim (`membership.teamId.is($.claims.currentTeam)`, or
   * `membership.team.id.is(…)`), or null for other conditions.
   */
  private claimFilter(source: string, item: Expr, label: string, nested: boolean): ClaimFilter | null {
    if (item.t !== "cmp" || item.ref.root !== "row") return null;
    const claim = claimOf(item.value);
    if (claim === null) return null;
    this.valuedClaim(claim, label, item);
    if (nested) throw new AccessCompileError(`${label}: ${describe(item)} compares a claim inside a membership nested in another; compare it on the outer membership's row`);
    if (item.op !== "eq") throw new AccessCompileError(`${label}: a membership row can only be required to equal a claim (${describe(item)}); $.not and isNot of a claim apply to the row's own columns`);
    const ref = this.ownRef(source, item.ref);
    if (ref.rels.length) throw new AccessCompileError(`${label}: ${describe(item)} compares a related row's field with a claim; compare the membership row's own column (its foreign key)`);
    this.checkUnrestricted(source, ref.field, label, item);
    return { field: ref.field, claim };
  }

  /** `row.parent.id` is the row's own foreign key column. */
  private ownRef(model: string, ref: PathRef): PathRef {
    if (ref.rels.length !== 1 || ref.field !== "id") return ref;
    const relation = this.schema.meta[model]!.forward[ref.rels[0]!];
    return relation ? { root: ref.root, rels: [], field: relation.fk } : ref;
  }

  private checkUnrestricted(model: string, field: string, label: string, expr: Expr) {
    if (!this.schema.meta[model]!.restrictedFields.includes(field)) return;
    throw new AccessCompileError(
      `${label}: ${describe(expr)} reads "${model}.${field}", which is restricted; clients that can't read it couldn't check the rule. Base the rule on a column that isn't restricted (or drop .restricted() from "${field}")`,
    );
  }

  private condition(expr: Extract<Expr, { t: "cmp" }>, field: string, label: string): Cond {
    if (expr.op === "in" || expr.op === "nin") return { t: expr.op, field, values: (expr.value as readonly unknown[]).map((value) => scalar(value, label, expr)) };
    const value = expr.value as Value;
    if (value.t === "claim") throw new AccessCompileError(`${label}: ${describe(expr)} compares a claim here; compare claims with the row's own columns`);
    return { t: expr.op, field, value: value.t === "viewerId" ? { viewerId: true } : scalar(value.v, label, expr) };
  }

  private explicit(model: string, expr: Extract<Expr, { t: "explicit" }>, label: string): TokenRef {
    const kind = this.registerKind({ id: expr.name, anchor: { t: "explicit", name: expr.name }, viewerFilter: null }, `explicit:${expr.name}`, null);
    if (!expr.ref) return { t: "global", kind };
    const ref = this.ownRef(model, expr.ref);
    if (ref.rels.length) {
      throw new AccessCompileError(
        `${label}: $.group("${expr.name}", row.${[...ref.rels, ref.field].join(".")}) anchors the group at a related row's field; anchor it at a column of the row itself (its id or a foreign key)`,
      );
    }
    this.checkUnrestricted(model, ref.field, label, expr);
    return ref.field === "id" ? { t: "id", kind } : { t: "fkToken", kind, column: ref.field };
  }

  /**
   * A membership `row(.rel).inverse.some(child => child.field.is(viewer) ∧ child filters)`: a viewer-side kind
   * anchored at the row's id or its foreign key. Conditions on the viewer's row go to `viewerFilters`. Null when the
   * membership can never hold.
   */
  private membershipAtom(model: string, expr: Extract<Expr, { t: "some" }>, names: readonly string[], label: string, viewerFilters: Expr[], nested = false): TokenRef | null {
    const deeper = () =>
      new AccessCompileError(
        `${label}: ${describe(expr)} reaches the viewer through more than one relation; some() must name the viewer's id on rows of an inverse relation of the row or of its parent (row.members.some(m => m.userId.is($.viewer.id)), isMember(row.team)). ` +
          (expr.rels.length > 1
            ? `Read it through the parent instead: $.canRead(row.${expr.rels[0]}), with the membership in "${this.targetOf(model, expr.rels.slice(0, 1))}"'s read rule`
            : `Compute the membership in an explicit group instead: $.group(name, row.id) with definePermissions(schema, rules, { groups })`),
      );
    if (expr.rels.length > 1) throw deeper();
    const parentModel = this.targetOf(model, expr.rels);
    const inverse = this.schema.meta[parentModel]!.inverse[expr.inverse]!;
    const conjuncts = this.dnf(expr.where, false, [], null, inverse.source, label, false);
    if (conjuncts.length === 0) return null;
    const literals = conjuncts[0]!;
    const direct = literals.find((literal) => literal.expr.t === "cmp" && literal.expr.ref.root === "row" && literal.expr.ref.rels.length === 0 && literal.expr.op === "eq" && isViewerId(literal.expr.value));
    const inner = literals.filter((literal) => literal.expr.t === "some" && hasViewer(literal.expr.where));
    if (!direct && inner.length === 1 && !nested && (inner[0]!.expr as Extract<Expr, { t: "some" }>).rels.length <= 1) {
      return this.composedAtom(model, expr, parentModel, inverse, literals, inner[0]!, names, label, viewerFilters);
    }
    if (!direct) {
      if (literals.some((literal) => hasViewer(literal.expr))) throw deeper();
      throw new AccessCompileError(
        `${label}: ${describe(expr)} is a condition on related rows that names no viewer; the row's readers can't follow from it. Base the branch on the row's own columns, or on a membership naming the viewer (child.userId.is($.viewer.id))`,
      );
    }
    const filters: Expr[] = [];
    const claims: ClaimFilter[] = [];
    for (const literal of literals) {
      if (literal === direct) continue;
      const item = literal.expr;
      const claimed = this.claimFilter(inverse.source, item, label, nested);
      if (claimed) {
        claims.push(claimed);
        continue;
      }
      if (item.t === "cmp" && item.ref.root === "viewer") {
        if (item.ref.rels.length || isViewerId(item.value)) throw new AccessCompileError(`${label}: conditions on the viewer must compare the viewer's own fields to literals (${describe(item)})`);
        viewerFilters.push(item);
        this.viewerFields.add(item.ref.field);
        continue;
      }
      if (item.t === "some" || item.t === "explicit" || item.t === "canRead") throw deeper();
      if (hasViewer(item)) throw new AccessCompileError(`${label}: membership rows may only be filtered by their own fields (${describe(item)})`);
      if (item.t !== "cmp" || item.ref.rels.length) throw new AccessCompileError(`${label}: membership filters must use fields of the membership row (${describe(item)})`);
      filters.push(item);
    }
    const viewerField = (direct.expr as Extract<Expr, { t: "cmp" }>).ref.field;
    const anchor: Extract<ViewerKindAnchor, { t: "members" }> = {
      t: "members",
      source: inverse.source,
      fk: inverse.fk,
      viewerField,
      filter: filters.length ? and(filters) : null,
      ...(claims.length ? { claims: sortedClaims(claims) } : {}),
    };
    this.addMembershipSource(anchor);
    const allNames = [...names, ...direct.names];
    const name = allNames.length ? allNames[allNames.length - 1]! : null;
    const description = `${parentModel}.${expr.inverse}${anchor.filter ? `{${describe(anchor.filter)}}` : ""}${describeClaims(anchor.claims)}`;
    const kind = this.registerKind({ id: description, anchor, viewerFilter: null }, stableStringify(anchor), name);
    if (!expr.rels.length) return { t: "id", kind };
    return { t: "fkToken", kind, column: this.schema.meta[model]!.forward[expr.rels[0]!]!.fk };
  }

  /**
   * `row(.rel).inverse.some(child => membership(child(.rel)))`: the viewer reaches the row through a membership it
   * shares, e.g. teammates (`user.memberships.some(m => isMember(m.team))`). Only one level: the inner membership
   * names the viewer directly.
   */
  private composedAtom(
    model: string,
    expr: Extract<Expr, { t: "some" }>,
    parentModel: string,
    inverse: { readonly source: string; readonly fk: string },
    literals: readonly Literal[],
    innerLiteral: Literal,
    names: readonly string[],
    label: string,
    viewerFilters: Expr[],
  ): TokenRef | null {
    const innerExpr = innerLiteral.expr as Extract<Expr, { t: "some" }>;
    const inner = this.membershipAtom(inverse.source, innerExpr, innerLiteral.names, label, viewerFilters, true);
    if (!inner) return null;
    if (inner.t !== "id" && inner.t !== "fkToken") throw new AccessCompileError(`${label}: ${describe(expr)} can't be computed for the viewer`);
    const filters: Expr[] = [];
    const claims: ClaimFilter[] = [];
    for (const literal of literals) {
      if (literal === innerLiteral) continue;
      const item = literal.expr;
      const claimed = this.claimFilter(inverse.source, item, label, false);
      if (claimed) {
        claims.push(claimed);
        continue;
      }
      if (item.t === "cmp" && item.ref.root === "viewer") {
        if (item.ref.rels.length || isViewerId(item.value)) throw new AccessCompileError(`${label}: conditions on the viewer must compare the viewer's own fields to literals (${describe(item)})`);
        viewerFilters.push(item);
        this.viewerFields.add(item.ref.field);
        continue;
      }
      if (item.t !== "cmp" || item.ref.rels.length || hasViewer(item)) throw new AccessCompileError(`${label}: ${describe(expr)} may only filter ${inverse.source} rows by their own fields (${describe(item)})`);
      filters.push(item);
    }
    const anchor: Extract<ViewerKindAnchor, { t: "composed" }> = {
      t: "composed",
      source: inverse.source,
      fk: inverse.fk,
      via: inner.t === "id" ? "id" : inner.column,
      inner: inner.kind,
      filter: filters.length ? and(filters) : null,
      ...(claims.length ? { claims: sortedClaims(claims) } : {}),
    };
    const name = names.length ? names[names.length - 1]! : null;
    const description = `${parentModel}.${expr.inverse}(${inner.kind})${anchor.filter ? `{${describe(anchor.filter)}}` : ""}${describeClaims(anchor.claims)}`;
    const kind = this.registerKind({ id: description, anchor, viewerFilter: null }, stableStringify(anchor), name);
    if (!expr.rels.length) return { t: "id", kind };
    return { t: "fkToken", kind, column: this.schema.meta[model]!.forward[expr.rels[0]!]!.fk };
  }

  /** `row.rel.field.is($.viewer.id)` outside `$.canRead(row.rel)`: the viewer holds the ids of `rel` rows naming it. */
  private parentViewerAtom(model: string, relationName: string, field: string, names: readonly string[]): TokenRef {
    const relation = this.schema.meta[model]!.forward[relationName]!;
    const anchor: Extract<ViewerKindAnchor, { t: "members" }> = { t: "members", source: relation.target, fk: "id", viewerField: field, filter: null };
    this.addMembershipSource(anchor);
    const name = names.length ? names[names.length - 1]! : null;
    const kind = this.registerKind({ id: `${relation.target}.${field}`, anchor, viewerFilter: null }, stableStringify(anchor), name);
    return { t: "fkToken", kind, column: relation.fk };
  }

  private addMembershipSource(anchor: Extract<ViewerKindAnchor, { t: "members" }>) {
    const key = `${anchor.source}.${anchor.viewerField}`;
    const source = this.membership.get(key) ?? { model: anchor.source, viewerField: anchor.viewerField, fields: new Set<string>() };
    const fields = source.fields as Set<string>;
    fields.add(anchor.viewerField);
    fields.add(anchor.fk);
    if (anchor.filter) collectFields(anchor.filter, fields);
    for (const filter of anchor.claims ?? []) fields.add(filter.field);
    this.membership.set(key, source);
  }

  /**
   * Registers a viewer-side kind and returns its (provisional, for named kinds) id. A kind named by a rule
   * (`defineRule(…, { name })`, `$.named`) takes the name; one name standing for several access paths gets the path's
   * number in the order of the paths' structures (`team.access#1`), as group kinds do.
   */
  private registerKind(kind: ViewerKind, structure: string, name: string | null): string {
    let id = kind.id;
    if (name !== null) {
      let paths = this.named.get(name);
      if (!paths) this.named.set(name, (paths = new Map()));
      id = paths.get(structure) ?? `${name}\u0000${structure}`;
      paths.set(structure, id);
    }
    const existing = this.kinds.get(id);
    if (existing && existing.structure !== structure) throw new AccessCompileError(`Group name "${id}" is used for two different access paths: ${existing.structure} vs ${structure}`);
    if (!existing) this.kinds.set(id, { kind: { ...kind, id }, structure });
    return id;
  }

  private finishNames(): Map<string, string> {
    const renamed = new Map<string, string>();
    for (const [name, paths] of this.named) {
      const structures = [...paths.keys()].sort();
      structures.forEach((structure, index) => renamed.set(paths.get(structure)!, structures.length === 1 ? name : `${name}#${index + 1}`));
    }
    for (const [id, { kind }] of this.kinds) {
      const inner = kind.anchor.t === "composed" ? kind.anchor.inner : null;
      if (inner !== null && !renamed.has(id) && renamed.has(inner)) renamed.set(id, id.replace(inner, renamed.get(inner)!));
    }
    const ids = new Set<string>();
    for (const id of this.kinds.keys()) {
      const final = renamed.get(id) ?? id;
      if (ids.has(final)) throw new AccessCompileError(`Group name "${final}" names a rule and another access path; rename the rule`);
      if (RESERVED_KINDS.has(final) || final.startsWith("claim:")) throw new AccessCompileError(`Group name "${final}" is reserved for the plan's own tokens; rename the rule`);
      ids.add(final);
    }
    return renamed;
  }
}

function notError(label: string, expr: Expr): AccessCompileError {
  return new AccessCompileError(
    `${label}: $.not(${describe(expr)}) isn't supported; $.not applies to a viewer-side membership (some() naming the viewer, a defineRule membership, $.group) or a claim, and conditions on the row's own columns`,
  );
}

function scalar(value: unknown, label: string, expr: Expr): Scalar {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  throw new AccessCompileError(`${label}: ${describe(expr)} compares with a value that isn't a string, number, boolean or null`);
}

function sortedClaims(claims: readonly ClaimFilter[]): ClaimFilter[] {
  const unique = new Map(claims.map((filter) => [`${filter.field}\u0000${filter.claim}`, filter]));
  return [...unique.values()].sort((a, b) => (a.field === b.field ? a.claim.localeCompare(b.claim) : a.field.localeCompare(b.field)));
}

function describeClaims(claims: readonly ClaimFilter[] | undefined): string {
  return claims?.length ? `[${claims.map((filter) => `${filter.field}=claim(${filter.claim})`).join(",")}]` : "";
}

/**
 * Stored viewer tokens of kinds with claim filters carry the claim tokens they need after this separator
 * (`kind|anchor␟claim:currentTeam|<teamId>`): a session holds the token before it when it holds every one of them.
 */
const QUALIFIER = "\u001f";

/** A stored token that holds only in sessions holding every one of `required` (claim tokens). */
export function qualifiedToken(held: string, required: readonly string[]): string {
  return required.length ? [held, ...required].join(QUALIFIER) : held;
}

/** Whether a stored token is held only in some sessions (a kind with claim filters). */
export function isQualified(stored: string): boolean {
  return stored.includes(QUALIFIER);
}

/** The token a stored one gives the sessions it holds in. */
export function heldToken(stored: string): string {
  const end = stored.indexOf(QUALIFIER);
  return end < 0 ? stored : stored.slice(0, end);
}

/** Whether a session holding `tokens` holds the stored token. */
export function holdsQualified(stored: string, tokens: ReadonlySet<string>): boolean {
  const parts = stored.split(QUALIFIER);
  for (let index = 1; index < parts.length; index++) if (!tokens.has(parts[index]!)) return false;
  return true;
}

/**
 * The tokens a session holds: its own (`sessionTokens`) and the viewer's stored ones, each stored token of a kind with
 * claim filters only when the session holds the claims it needs.
 */
export function heldTokens(own: readonly string[], stored: Iterable<string>): string[] {
  const session = new Set(own);
  const out = new Set(own);
  for (const each of stored) {
    if (!isQualified(each)) out.add(each);
    else if (holdsQualified(each, session)) out.add(heldToken(each));
  }
  return [...out].sort();
}

function collectFields(expr: Expr, into: Set<string>) {
  if (expr.t === "cmp") into.add(expr.ref.field);
  else if (expr.t === "and" || expr.t === "or") expr.items.forEach((item) => collectFields(item, into));
  else if (expr.t === "not" || expr.t === "named" || expr.t === "label") collectFields(expr.item, into);
}

/** Compiles the read and field read rules of `permissions` into the access plan and its viewer-side kinds. */
export function compilePlan(schema: AnySchema, permissions: Permissions<any>): CompiledAccess {
  return new PlanCompiler(schema, permissions).compile();
}

/**
 * The tokens a viewer holds: the session's (`public|*`, `authenticated|*`, `user|<id>`, `claim:<name>|*`), and
 * `${kind}|${anchor}` for every viewer-side kind it belongs to, read from `db`.
 */
/** Reads repeated while computing one viewer's tokens (kinds over the same memberships) run once. */
function memoized(db: DataAccess): DataAccess {
  const gets = new Map<string, Promise<RowObject | null>>();
  const finds = new Map<string, Promise<RowObject[]>>();
  return {
    get(model, id) {
      const key = `${model}\u0000${id}`;
      let read = gets.get(key);
      if (!read) gets.set(key, (read = Promise.resolve(db.get(model, id))));
      return read;
    },
    find(model, field, value) {
      const key = `${model}\u0000${field}\u0000${JSON.stringify(value)}`;
      let read = finds.get(key);
      if (!read) finds.set(key, (read = Promise.resolve(db.find(model, field, value))));
      return read;
    },
    ...(db.prefetch ? { prefetch: db.prefetch.bind(db) } : {}),
  };
}

export async function viewerTokens(
  compiled: CompiledAccess,
  permissions: Permissions<any>,
  db: DataAccess,
  viewer: { readonly id: string | null; readonly claims?: SessionClaims },
): Promise<string[]> {
  const out = new Set(sessionTokens(viewer.id, viewer.claims));
  db = memoized(db);
  const viewerRow = viewer.id === null ? null : await db.get(permissions.viewerModel, viewer.id);
  if (viewer.id === null || !viewerRow) return [...out].sort();
  const interpreter = new RuleInterpreter(permissions, db);
  const session = { id: viewer.id };
  const counts = new Map<string, number>();
  const add = (kind: string, anchor: unknown, required: readonly string[] = []) => {
    const before = out.size;
    out.add(qualifiedToken(token(kind, anchor), required));
    if (out.size !== before) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  };
  /** The claim tokens a membership row's token needs, or null when a claim's field is null (no session holds it). */
  const requiredClaims = (claims: readonly ClaimFilter[] | undefined, row: RowObject): string[] | null => {
    const required: string[] = [];
    for (const filter of claims ?? []) {
      const value = row[filter.field];
      if (value == null) return null;
      required.push(claimToken(filter.claim, String(value)));
    }
    return required;
  };
  // Composed kinds read the tokens of their inner kind, so they come last.
  const ordered = [...compiled.kinds.values()].sort((a, b) => Number(a.anchor.t === "composed") - Number(b.anchor.t === "composed"));
  for (const kind of ordered) {
    if (kind.viewerFilter && !(await interpreter.check(kind.viewerFilter, permissions.viewerModel, viewerRow, session))) continue;
    switch (kind.anchor.t) {
      case "viewer":
        add(kind.id, "*");
        break;
      case "explicit":
        for (const anchor of await permissions.groups[kind.anchor.name]!.members(viewer.id, db)) add(kind.id, anchor);
        break;
      case "members": {
        const anchor = kind.anchor;
        for (const row of await db.find(anchor.source, anchor.viewerField, viewer.id)) {
          if (anchor.filter && !(await interpreter.check(anchor.filter, anchor.source, row, session))) continue;
          const id = row[anchor.fk];
          const required = requiredClaims(anchor.claims, row);
          if (id != null && required) add(kind.id, id, required);
        }
        break;
      }
      case "composed": {
        const anchor = kind.anchor;
        const prefix = `${anchor.inner}|`;
        const inner = [...out].filter((held) => held.startsWith(prefix)).map((held) => held.slice(prefix.length));
        for (const value of inner) {
          const rows = anchor.via === "id" ? [await db.get(anchor.source, value)].filter((row): row is RowObject => row !== null) : await db.find(anchor.source, anchor.via, value);
          for (const row of rows) {
            if (anchor.filter && !(await interpreter.check(anchor.filter, anchor.source, row, session))) continue;
            const id = row[anchor.fk];
            const required = requiredClaims(anchor.claims, row);
            if (id != null && required) add(kind.id, id, required);
          }
        }
        break;
      }
    }
  }
  for (const [kind, count] of counts) {
    if (count > LARGE_KIND && !warnedKinds.has(kind)) {
      warnedKinds.add(kind);
      console.warn(`clientdb: viewer ${viewer.id} holds ${count} "${kind}" tokens (over ${LARGE_KIND}); every change to this kind's sources recomputes them. Consider a coarser rule (e.g. a shared team token).`);
    }
  }
  return [...out].sort();
}

const LARGE_KIND = 10_000;
const warnedKinds = new Set<string>();

/** A rule condition as text, for compile errors. */
export function describe(expr: Expr | null): string {
  if (!expr) return "true";
  switch (expr.t) {
    case "true":
    case "false":
    case "public":
    case "authenticated":
      return expr.t;
    case "and":
      return expr.items.map(describe).join(" ∧ ");
    case "or":
      return `(${expr.items.map(describe).join(" ∨ ")})`;
    case "not":
      return `¬(${describe(expr.item)})`;
    case "named":
      return `${expr.name}:${describe(expr.item)}`;
    case "label":
      return `[${expr.name}] ${describe(expr.item)}`;
    case "cmp": {
      const path = [expr.ref.root === "viewer" ? "viewer" : "", ...expr.ref.rels, expr.ref.field].filter(Boolean).join(".");
      const op = { eq: "=", ne: "≠", in: "∈", nin: "∉" }[expr.op];
      const value = Array.isArray(expr.value)
        ? JSON.stringify(expr.value)
        : (expr.value as Value).t === "viewerId"
          ? "viewer.id"
          : (expr.value as Value).t === "claim"
            ? `claim(${(expr.value as { name: string }).name})`
            : JSON.stringify((expr.value as { v: unknown }).v);
      return `${path}${op}${value}`;
    }
    case "some":
      return `∃${[...expr.rels, expr.inverse].join(".")}(${describe(expr.where)})`;
    case "canRead":
      return `canRead(${expr.rels.join(".")})`;
    case "explicit":
      return `group(${expr.name}${expr.ref ? `@${[...expr.ref.rels, expr.ref.field].join(".")}` : ""})`;
    case "claim":
      return `claim(${expr.name})`;
  }
}
