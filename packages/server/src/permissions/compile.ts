import type { AnySchema } from "@clientdb/schema";
import type { Expr, PathRef, Permissions, Value } from "./ir";

/* ------------------------------------------------------------------------------------------------
 * Access plan types
 * ---------------------------------------------------------------------------------------------- */

export type AnchorStep = { readonly t: "fwd"; readonly rel: string } | { readonly t: "inv"; readonly inverse: string; readonly guard: Expr | null };

export type GroupAnchor =
  | { readonly t: "explicit"; readonly name: string }
  /** Global group of the sessions granted the claim (`claim:<name>`); no viewer data involved. */
  | { readonly t: "claim"; readonly name: string }
  | { readonly t: "public" }
  | { readonly t: "authenticated" }
  | { readonly t: "viewer" }
  | { readonly t: "user" }
  /** Viewer is a member of the anchor entity through `anchorModel[inverse]` rows with `viewerField = viewer.id`. */
  | {
      readonly t: "members";
      readonly anchorModel: string;
      readonly inverse: string;
      readonly source: string;
      readonly fk: string;
      readonly viewerField: string;
      readonly filter: Expr | null;
    };

export interface GroupKind {
  readonly id: string;
  readonly anchor: GroupAnchor;
  /** Predicate over the viewer's own row that must also hold (e.g. `status = active`). */
  readonly viewerFilter: Expr | null;
}

export interface Route {
  readonly kind: string;
  /** Row-relative predicate without viewer references. */
  readonly guard: Expr | null;
  readonly steps: readonly AnchorStep[];
  /** For `user` and anchored `explicit` kinds: the field at the end of `steps` holding the anchor value. */
  readonly userField: string | null;
  /** Deny route: matching viewers must not see the row even if an allow route matches. */
  readonly deny?: boolean;
}

/** When `model.fields` change (or a row is inserted/deleted), walk `reverse` to find affected rows. */
export interface Watch {
  readonly target: string;
  readonly model: string;
  readonly fields: ReadonlySet<string>;
  readonly reverse: readonly ReverseStep[];
}

/** `fwd`: rows of `model` whose `fk` equals the current id. `inv`: the parent id is `current[fk]`. */
export type ReverseStep = { readonly t: "fwd"; readonly model: string; readonly fk: string } | { readonly t: "inv"; readonly fk: string; readonly parent: string };

export interface MembershipSource {
  readonly model: string;
  readonly viewerField: string;
  readonly fields: ReadonlySet<string>;
}

export interface AccessPlan {
  readonly kinds: ReadonlyMap<string, GroupKind>;
  readonly routes: Readonly<Record<string, readonly Route[]>>;
  /** Routes of the field read rules, per model and restricted field: the groups whose viewers read the field. */
  readonly fieldRoutes: Readonly<Record<string, Readonly<Record<string, readonly Route[]>>>>;
  readonly watches: readonly Watch[];
  readonly membershipSources: readonly MembershipSource[];
  /** Viewer-row fields that affect the viewer's groups. */
  readonly viewerFields: ReadonlySet<string>;
  readonly usesPublic: boolean;
  /**
   * Models whose read rule is exactly `$.canRead(row.parent)`: their groups always equal their parent's, so the
   * engine re-tags them set-based when the parent's groups change.
   */
  readonly inherit: Readonly<Record<string, { readonly parent: string; readonly fk: string }>>;
  explain(): string;
}

export class AccessCompileError extends Error {}

/* ------------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------------- */

const TRUE: Expr = { t: "true" };
const FALSE: Expr = { t: "false" };

function and(items: Expr[]): Expr {
  const flat = items.filter((i) => i.t !== "true");
  if (flat.some((i) => i.t === "false")) return FALSE;
  if (flat.length === 0) return TRUE;
  return flat.length === 1 ? flat[0]! : { t: "and", items: flat };
}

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
      const value = Array.isArray(expr.value) ? JSON.stringify(expr.value) : (expr.value as Value).t === "viewerId" ? "viewer.id" : JSON.stringify((expr.value as { v: unknown }).v);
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

/** Whether a condition says "any signed-in viewer" itself, here or inside a membership. */
function mentionsAuthenticated(expr: Expr): boolean {
  switch (expr.t) {
    case "authenticated":
      return true;
    case "and":
    case "or":
      return expr.items.some(mentionsAuthenticated);
    case "named":
    case "label":
      return mentionsAuthenticated(expr.item);
    case "some":
      return mentionsAuthenticated(expr.where);
    default:
      return false;
  }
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

/* ------------------------------------------------------------------------------------------------
 * Compiler
 * ---------------------------------------------------------------------------------------------- */

interface Atom {
  readonly expr: Expr;
  readonly names: readonly string[];
}

class Compiler {
  readonly kinds = new Map<string, GroupKind>();
  private readonly kindStructure = new Map<string, string>();
  /** A rule name → the provisional kind id of each access path it names (see `finishNames`). */
  private readonly named = new Map<string, Map<string, string>>();
  readonly routes: Record<string, Route[]> = {};
  readonly fieldRoutes: Record<string, Record<string, Route[]>> = {};
  readonly watches: Watch[] = [];
  readonly membership = new Map<string, MembershipSource>();
  readonly viewerFields = new Set<string>();
  usesPublic = false;

  constructor(
    private readonly schema: AnySchema,
    private readonly permissions: Permissions<any>,
  ) {}

  private targetOf(model: string, rels: readonly string[]): string {
    let current = model;
    for (const rel of rels) {
      const relation = this.schema.meta[current]!.forward[rel];
      if (!relation) throw new AccessCompileError(`Unknown relation "${rel}" on ${current}`);
      current = relation.target;
    }
    return current;
  }

  /** Inlines `canRead` with path prefixes; drops excluded named branches. */
  expand(expr: Expr, model: string, prefix: readonly string[], except: ReadonlySet<string>, depth: number): Expr {
    const rec = (e: Expr) => this.expand(e, model, prefix, except, depth);
    switch (expr.t) {
      case "and":
        return { t: "and", items: expr.items.map(rec) };
      case "or":
        return { t: "or", items: expr.items.map(rec) };
      case "not":
        return { t: "not", item: rec(expr.item) };
      case "named":
        return except.has(expr.name) ? FALSE : { t: "named", name: expr.name, item: rec(expr.item) };
      case "label":
        // Labels only exist for `except`, explain and rejections: they never name a group kind.
        return except.has(expr.name) ? FALSE : rec(expr.item);
      case "cmp":
        return expr.ref.root === "row" ? { ...expr, ref: { ...expr.ref, rels: [...prefix, ...expr.ref.rels] } } : expr;
      case "explicit":
        return expr.ref ? { ...expr, ref: { ...expr.ref, rels: [...prefix, ...expr.ref.rels] } } : expr;
      case "some":
        // `where` is relative to the child row, so no prefix inside it; nested canRead there is expanded relative to the child.
        return { ...expr, rels: [...prefix, ...expr.rels], where: this.expand(expr.where, this.schema.meta[this.targetOf(model, expr.rels)]!.inverse[expr.inverse]!.source, [], new Set(), depth) };
      case "canRead": {
        if (depth > 16) throw new AccessCompileError("canRead() nesting is too deep (cycle?)");
        const target = this.targetOf(model, expr.rels);
        const rule = this.permissions.read[target];
        if (!rule) return FALSE;
        return this.expand(rule, target, [...prefix, ...expr.rels], except, depth + 1);
      }
      default:
        return expr;
    }
  }

  /** Negation normal form + disjunctive normal form. Each conjunct is a list of annotated atoms. */
  dnf(expr: Expr, negated: boolean, names: readonly string[]): Atom[][] {
    switch (expr.t) {
      case "true":
        return negated ? [] : [[]];
      case "false":
        return negated ? [[]] : [];
      case "public":
      case "authenticated":
        if (negated) throw new AccessCompileError(`not(${expr.t}) is not supported`);
        return [[{ expr, names }]];
      case "named":
        return this.dnf(expr.item, negated, [...names, expr.name]);
      case "label":
        return this.dnf(expr.item, negated, names);
      case "not":
        return this.dnf(expr.item, !negated, names);
      case "and":
      case "or": {
        const isAnd = (expr.t === "and") !== negated;
        const parts = expr.items.map((item) => this.dnf(item, negated, names));
        if (!isAnd) return parts.flat();
        return parts.reduce<Atom[][]>((acc, part) => acc.flatMap((a) => part.map((b) => [...a, ...b])), [[]]);
      }
      case "cmp": {
        if (!negated) return [[{ expr, names }]];
        const flipped = { eq: "ne", ne: "eq", in: "nin", nin: "in" } as const;
        return [[{ expr: { ...expr, op: flipped[expr.op] }, names }]];
      }
      case "some": {
        if (negated) {
          if (hasViewer(expr.where) && this.dnf(expr.where, false, []).length !== 1) {
            throw new AccessCompileError(`Negated membership (${describe(expr)}) must have a single condition per membership row`);
          }
          return [[{ expr: { t: "not", item: expr }, names }]];
        }
        if (!hasViewer(expr.where)) return [[{ expr, names }]];
        // Distribute: ∃(A ∨ B) = ∃A ∨ ∃B, so every membership atom has a single-conjunct `where`.
        return this.dnf(expr.where, false, []).map((conjunct) => [
          { expr: { ...expr, where: and(conjunct.map((a) => (a.names.length ? namedWrap(a) : a.expr))) }, names },
        ]);
      }
      case "canRead":
        throw new AccessCompileError("canRead must be expanded before DNF");
      case "explicit":
        if (negated) throw new AccessCompileError(`Negated explicit groups (${describe(expr)}) are not supported`);
        return [[{ expr, names }]];
      case "claim":
        if (negated) throw new AccessCompileError(`A read rule can't require a claim to be missing (${describe(expr)}): a session only ever gains rows through its claims`);
        return [[{ expr, names }]];
    }
  }

  /**
   * A kind named by a rule (`defineRule(…, { name })`, `$.named`). One name may stand for several access paths (an
   * owner column or a membership): each path gets its own group, named once every rule is compiled (`finishNames`).
   */
  private registerNamed(name: string, anchor: GroupAnchor, viewerFilter: Expr | null, structure: string): string {
    let paths = this.named.get(name);
    if (!paths) this.named.set(name, (paths = new Map()));
    const provisional = paths.get(structure) ?? `${name}\u0000${structure}`;
    paths.set(structure, provisional);
    return this.registerKind({ id: provisional, anchor, viewerFilter }, structure);
  }

  /**
   * Gives named kinds their group names: the rule's name when it names one access path, else the name with the
   * path's number in the order of the paths' structures (`team.access#1`, `team.access#2`), so the names don't depend
   * on the order rules are compiled in.
   */
  finishNames() {
    const renamed = new Map<string, string>();
    for (const [name, paths] of this.named) {
      const structures = [...paths.keys()].sort();
      structures.forEach((structure, index) => renamed.set(paths.get(structure)!, structures.length === 1 ? name : `${name}#${index + 1}`));
    }
    const kinds = [...this.kinds.values()];
    this.kinds.clear();
    for (const kind of kinds) {
      const id = renamed.get(kind.id) ?? kind.id;
      if (this.kinds.has(id)) throw new AccessCompileError(`Group name "${id}" names a rule and another access path; rename the rule`);
      this.kinds.set(id, id === kind.id ? kind : { ...kind, id });
    }
    const rename = (routes: Route[]) => routes.map((route) => (renamed.has(route.kind) ? { ...route, kind: renamed.get(route.kind)! } : route));
    for (const [model, routes] of Object.entries(this.routes)) this.routes[model] = rename(routes);
    for (const fields of Object.values(this.fieldRoutes)) for (const [field, routes] of Object.entries(fields)) fields[field] = rename(routes);
  }

  private registerKind(kind: GroupKind, structure: string): string {
    const existing = this.kindStructure.get(kind.id);
    if (existing !== undefined && existing !== structure) {
      throw new AccessCompileError(`Group name "${kind.id}" is used for two different access paths: ${existing} vs ${structure}`);
    }
    if (existing === undefined) {
      this.kinds.set(kind.id, kind);
      this.kindStructure.set(kind.id, structure);
    }
    if (kind.anchor.t === "public") this.usesPublic = true;
    return kind.id;
  }

  /**
   * Classifies a conjunct at `model` into (anchor path, terminal, guard, viewerFilter). Returns null
   * when the conjunct references no viewer data at all (an "authenticated" branch).
   */
  private classify(
    model: string,
    atoms: readonly Atom[],
    where: string,
  ): { steps: AnchorStep[]; terminal: Terminal; guard: Expr[]; viewerFilter: Expr[]; names: readonly string[]; denies: Atom[] } {
    const guard: Expr[] = [];
    const viewerFilter: Expr[] = [];
    const denies: Atom[] = [];
    let anchor: { steps: AnchorStep[]; terminal: Terminal; names: readonly string[] } | null = null;
    // `public` holds for every session, so it only anchors a conjunct that names nobody narrower.
    let publicNames: readonly string[] | null = null;
    let signedIn = false;
    const setAnchor = (value: { steps: AnchorStep[]; terminal: Terminal; names: readonly string[] }) => {
      if (anchor) throw new AccessCompileError(`${where}: a branch combines two viewer access paths (${describe(atomsToExpr(atoms))}); split it or use an explicit group`);
      anchor = value;
    };

    for (const atom of atoms) {
      const expr = atom.expr;
      if (expr.t === "public") {
        publicNames = atom.names;
        continue;
      }
      // Any signed-in viewer: the anchor-less "authenticated" terminal below, made explicit.
      if (expr.t === "authenticated") {
        signedIn = true;
        continue;
      }
      if (!hasViewer(expr)) {
        guard.push(expr);
        continue;
      }
      if (expr.t === "not" && expr.item.t === "some") {
        denies.push({ expr: expr.item, names: atom.names });
        continue;
      }
      if (expr.t === "claim") {
        setAnchor({ steps: [], terminal: { t: "claim", name: expr.name }, names: [] });
        continue;
      }
      if (expr.t === "explicit") {
        const steps = (expr.ref?.rels ?? []).map((rel): AnchorStep => ({ t: "fwd", rel }));
        setAnchor({ steps, terminal: { t: "explicit", name: expr.name, field: expr.ref?.field ?? null }, names: [expr.name] });
        continue;
      }
      if (expr.t === "cmp") {
        if (expr.ref.root === "viewer") {
          if (!Array.isArray(expr.value) && (expr.value as Value).t !== "lit") throw new AccessCompileError(`${where}: compare viewer fields to literals only (${describe(expr)})`);
          viewerFilter.push(expr);
          this.viewerFields.add(expr.ref.field);
          if (expr.ref.rels.length) throw new AccessCompileError(`${where}: viewer filters must use the viewer's own fields (${describe(expr)})`);
          continue;
        }
        if (expr.op !== "eq") throw new AccessCompileError(`${where}: only equality with viewer.id is routable (${describe(expr)})`);
        setAnchor({ steps: expr.ref.rels.map((rel) => ({ t: "fwd", rel })), terminal: { t: "user", field: expr.ref.field }, names: atom.names });
        continue;
      }
      if (expr.t === "some") {
        const parentModel = this.targetOf(model, expr.rels);
        const inverse = this.schema.meta[parentModel]!.inverse[expr.inverse]!;
        const childAtoms = this.dnf(expr.where, false, [])[0] ?? [];
        const direct = childAtoms.find((a) => a.expr.t === "cmp" && a.expr.ref.root === "row" && a.expr.ref.rels.length === 0 && !Array.isArray(a.expr.value) && (a.expr.value as Value).t === "viewerId");
        const fwd = expr.rels.map((rel): AnchorStep => ({ t: "fwd", rel }));
        if (direct) {
          const filter: Expr[] = [];
          for (const a of childAtoms) {
            if (a === direct) continue;
            if (a.expr.t === "cmp" && a.expr.ref.root === "viewer") {
              viewerFilter.push(a.expr);
              this.viewerFields.add(a.expr.ref.field);
              continue;
            }
            if (hasViewer(a.expr)) throw new AccessCompileError(`${where}: membership rows may only be filtered by their own fields (${describe(a.expr)})`);
            if (a.expr.t !== "cmp" || a.expr.ref.rels.length) throw new AccessCompileError(`${where}: membership filters must use fields of the membership row (${describe(a.expr)})`);
            filter.push(a.expr);
          }
          const viewerField = (direct.expr as Extract<Expr, { t: "cmp" }>).ref.field;
          setAnchor({
            steps: fwd,
            terminal: { t: "members", anchorModel: parentModel, inverse: expr.inverse, source: inverse.source, fk: inverse.fk, viewerField, filter: filter.length ? and(filter) : null },
            names: [...atom.names, ...direct.names],
          });
          continue;
        }
        // The membership is further away: extend the anchor path through the child rows.
        const inner = this.classify(inverse.source, childAtoms, where);
        if (inner.denies.length) throw new AccessCompileError(`${where}: a negated membership must apply to the whole rule, not sit inside another membership (${describe(expr)})`);
        viewerFilter.push(...inner.viewerFilter);
        setAnchor({
          steps: [...fwd, { t: "inv", inverse: expr.inverse, guard: inner.guard.length ? and(inner.guard) : null }, ...inner.steps],
          terminal: inner.terminal,
          names: [...atom.names, ...inner.names],
        });
        continue;
      }
      throw new AccessCompileError(`${where}: unsupported expression ${describe(expr)}`);
    }

    const resolved = anchor as { steps: AnchorStep[]; terminal: Terminal; names: readonly string[] } | null;
    if (!resolved) {
      if (publicNames && !signedIn && !viewerFilter.length) return { steps: [], terminal: { t: "public" }, guard, viewerFilter, names: publicNames, denies };
      return { steps: [], terminal: viewerFilter.length ? { t: "viewer" } : { t: "authenticated" }, guard, viewerFilter, names: atoms.flatMap((a) => a.names), denies };
    }
    return { ...resolved, guard, viewerFilter, denies };
  }

  compileModel(model: string) {
    const rule = this.permissions.read[model];
    if (!rule || this.schema.meta[model]!.serverOnly) return;
    this.routes[model] = this.compileRule(model, rule, `read rule of "${model}"`);
    const fields = this.permissions.fieldRead[model] ?? {};
    if (Object.keys(fields).length) {
      this.fieldRoutes[model] = Object.fromEntries(Object.entries(fields).map(([field, fieldRule]) => [field, this.compileRule(model, fieldRule, `field rule of "${model}.${field}"`)]));
    }
  }

  private compileRule(model: string, rule: Expr, label: string): Route[] {
    const expanded = this.expand(rule, model, [], new Set(), 0);
    const conjuncts = this.dnf(expanded, false, []);
    const routes: Route[] = [];
    let denySignature: string | null = null;
    for (const atoms of conjuncts) {
      const classified = this.classify(model, atoms, label);
      if (classified.terminal.t === "authenticated" && !classified.denies.length && !atoms.some((a) => mentionsAuthenticated(a.expr))) {
        const branch = atoms.length ? describe(atomsToExpr(atoms)) : "true";
        throw new AccessCompileError(
          `${label} has no viewer condition (${branch}), so every signed-in user could read it. Wrap it in and(authenticated, …) if that's intended, or use public to include anonymous sessions`,
        );
      }
      const signature = JSON.stringify(classified.denies.map((d) => d.expr).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
      if (denySignature !== null && signature !== denySignature) {
        throw new AccessCompileError(`${label}: a negated membership must apply to the whole rule (every branch), e.g. and(not(…), or(…))`);
      }
      if (denySignature === null) {
        denySignature = signature;
        for (const deny of classified.denies) {
          const denied = this.classify(model, [deny], `deny in ${label}`);
          if (denied.terminal.t !== "members" && denied.terminal.t !== "user") throw new AccessCompileError(`${label}: deny must be a membership (${describe(deny.expr)})`);
          // Denies are tagged per denied user, reached through the membership rows themselves, so adding or
          // removing such a row re-routes this row (a move-out/move-in) instead of changing anyone's groups.
          const steps: AnchorStep[] = denied.terminal.t === "members" ? [...denied.steps, { t: "inv", inverse: denied.terminal.inverse, guard: denied.terminal.filter }] : denied.steps;
          const userField = denied.terminal.t === "members" ? denied.terminal.viewerField : denied.terminal.field;
          const denyViewerFilter = denied.viewerFilter.length ? and(denied.viewerFilter) : null;
          const structure = `user${denyViewerFilter ? `[${describe(denyViewerFilter)}]` : ""}`;
          const kind = this.registerKind({ id: structure, anchor: { t: "user" }, viewerFilter: denyViewerFilter }, structure);
          const route: Route = { kind, guard: denied.guard.length ? and(denied.guard) : null, steps, userField, deny: true };
          routes.push(route);
          this.collectRouteWatches(model, route);
        }
      }
      const viewerFilter = classified.viewerFilter.length ? and(classified.viewerFilter) : null;
      const anchor: GroupAnchor = classified.terminal.t === "user" ? { t: "user" } : classified.terminal.t === "explicit" ? { t: "explicit", name: classified.terminal.name } : classified.terminal;
      if (anchor.t === "claim" && viewerFilter) {
        throw new AccessCompileError(`${label}: a claim combines only with conditions on the row (${describe(atomsToExpr(atoms))}); give the session a claim that already includes the viewer condition`);
      }
      const structure = `${anchorDescription(anchor)}${viewerFilter ? `[${describe(viewerFilter)}]` : ""}`;
      // One group per claim, whatever names the branch carries: sessions are granted it by name.
      const name = anchor.t === "claim" ? structure : classified.names.length ? classified.names[classified.names.length - 1]! : structure;
      const kind = anchor.t === "claim" || anchor.t === "explicit" || name === structure ? this.registerKind({ id: name, anchor, viewerFilter }, structure) : this.registerNamed(name, anchor, viewerFilter, structure);
      if (anchor.t === "members") this.addMembershipSource(anchor);
      const userField = classified.terminal.t === "user" ? classified.terminal.field : classified.terminal.t === "explicit" ? classified.terminal.field : null;
      const route: Route = { kind, guard: classified.guard.length ? and(classified.guard) : null, steps: classified.steps, userField };
      routes.push(route);
      this.collectRouteWatches(model, route);
    }
    return dedupeRoutes(routes);
  }

  private addMembershipSource(anchor: Extract<GroupAnchor, { t: "members" }>) {
    const source = this.membership.get(anchor.source + "." + anchor.viewerField) ?? { model: anchor.source, viewerField: anchor.viewerField, fields: new Set<string>() };
    const fields = source.fields as Set<string>;
    fields.add(anchor.viewerField);
    fields.add(anchor.fk);
    if (anchor.filter) collectFields(anchor.filter, fields);
    this.membership.set(anchor.source + "." + anchor.viewerField, source);
  }

  private watch(target: string, model: string, fields: Iterable<string>, reverse: readonly ReverseStep[]) {
    this.watches.push({ target, model, fields: new Set(fields), reverse });
  }

  /** Dependencies of a path of forward relations starting at `model` (whose rows are reached by `reverse`). */
  private watchPath(target: string, model: string, rels: readonly string[], field: string | null, reverse: readonly ReverseStep[]) {
    let current = model;
    let revision = reverse;
    for (const rel of rels) {
      const relation = this.schema.meta[current]!.forward[rel]!;
      this.watch(target, current, [relation.fk], revision);
      revision = [{ t: "fwd", model: current, fk: relation.fk }, ...revision];
      current = relation.target;
    }
    if (field !== null) this.watch(target, current, [field], revision);
    return { model: current, reverse: revision };
  }

  private watchExpr(target: string, model: string, expr: Expr, reverse: readonly ReverseStep[]) {
    switch (expr.t) {
      case "and":
      case "or":
        for (const item of expr.items) this.watchExpr(target, model, item, reverse);
        return;
      case "not":
      case "named":
      case "label":
        this.watchExpr(target, model, expr.item, reverse);
        return;
      case "cmp":
        if (expr.ref.root === "row") this.watchPath(target, model, expr.ref.rels, expr.ref.field, reverse);
        return;
      case "some": {
        const end = this.watchPath(target, model, expr.rels, null, reverse);
        const inverse = this.schema.meta[end.model]!.inverse[expr.inverse]!;
        const childReverse: ReverseStep[] = [{ t: "inv", fk: inverse.fk, parent: end.model }, ...end.reverse];
        this.watch(target, inverse.source, [inverse.fk], childReverse);
        this.watchExpr(target, inverse.source, expr.where, childReverse);
        return;
      }
      default:
        return;
    }
  }

  private collectRouteWatches(model: string, route: Route) {
    // Inserting/deleting the row itself always re-routes it.
    this.watch(model, model, [], []);
    if (route.guard) this.watchExpr(model, model, route.guard, []);
    let current = model;
    let reverse: readonly ReverseStep[] = [];
    for (const step of route.steps) {
      if (step.t === "fwd") {
        const end = this.watchPath(model, current, [step.rel], null, reverse);
        current = end.model;
        reverse = end.reverse;
      } else {
        const inverse = this.schema.meta[current]!.inverse[step.inverse]!;
        const childReverse: ReverseStep[] = [{ t: "inv", fk: inverse.fk, parent: current }, ...reverse];
        this.watch(model, inverse.source, [inverse.fk], childReverse);
        if (step.guard) this.watchExpr(model, inverse.source, step.guard, childReverse);
        current = inverse.source;
        reverse = childReverse;
      }
    }
    if (route.userField) this.watch(model, current, [route.userField], reverse);
  }
}

type Terminal = { t: "user"; field: string } | { t: "explicit"; name: string; field: string | null } | { t: "claim"; name: string } | { t: "public" } | { t: "authenticated" } | { t: "viewer" } | Extract<GroupAnchor, { t: "members" }>;

function namedWrap(atom: Atom): Expr {
  return atom.names.reduceRight<Expr>((item, name) => ({ t: "named", name, item }), atom.expr);
}

function atomsToExpr(atoms: readonly Atom[]): Expr {
  return and(atoms.map((a) => a.expr));
}

function anchorDescription(anchor: GroupAnchor): string {
  if (anchor.t === "explicit") return `explicit:${anchor.name}`;
  if (anchor.t === "claim") return `claim:${anchor.name}`;
  if (anchor.t !== "members") return anchor.t;
  return `${anchor.anchorModel}.${anchor.inverse}${anchor.filter ? `{${describe(anchor.filter)}}` : ""}`;
}

function collectFields(expr: Expr, into: Set<string>) {
  if (expr.t === "cmp") into.add(expr.ref.field);
  else if (expr.t === "and" || expr.t === "or") expr.items.forEach((i) => collectFields(i, into));
  else if (expr.t === "not" || expr.t === "named" || expr.t === "label") collectFields(expr.item, into);
}

function guardAtoms(guard: Expr | null): Set<string> {
  if (!guard) return new Set();
  const items = guard.t === "and" ? guard.items : [guard];
  return new Set(items.map((item) => JSON.stringify(item)));
}

/** Drops duplicate routes and routes whose guard is a superset of another route to the same anchor. */
function dedupeRoutes(routes: Route[]): Route[] {
  const keyed = routes.map((route) => ({ route, anchor: JSON.stringify([route.kind, route.steps, route.userField, !!route.deny]), atoms: guardAtoms(route.guard) }));
  return keyed
    .filter((a, i) =>
      !keyed.some((b, j) => {
        if (i === j || a.anchor !== b.anchor || b.atoms.size > a.atoms.size) return false;
        if (![...b.atoms].every((atom) => a.atoms.has(atom))) return false;
        return b.atoms.size < a.atoms.size || j < i;
      }),
    )
    .map((k) => k.route);
}

function stepsDescription(steps: readonly AnchorStep[]): string {
  return steps.map((s) => (s.t === "fwd" ? s.rel : `${s.inverse}[*${s.guard ? ` | ${describe(s.guard)}` : ""}]`)).join(".");
}

export function compileAccess(permissions: Permissions<any>): AccessPlan {
  const compiler = new Compiler(permissions.schema, permissions);
  for (const model of Object.keys(permissions.schema.meta)) compiler.compileModel(model);
  compiler.finishNames();
  const kinds = compiler.kinds;
  const routes = compiler.routes;
  const fieldRoutes = compiler.fieldRoutes;
  const watches = dedupeWatches(compiler.watches);
  const membershipSources = [...compiler.membership.values()];
  const inherit: Record<string, { parent: string; fk: string }> = {};
  for (const [model, rule] of Object.entries(permissions.read)) {
    const meta = permissions.schema.meta[model]!;
    // Restricted fields are routed by the row's own field rules.
    if (meta.restrictedFields.length || rule.t !== "canRead" || rule.rels.length !== 1) continue;
    const parent = meta.forward[rule.rels[0]!]!;
    if (!permissions.read[parent.target]) continue;
    inherit[model] = { parent: parent.target, fk: parent.fk };
  }
  return {
    inherit,
    kinds,
    routes,
    fieldRoutes,
    watches,
    membershipSources,
    viewerFields: compiler.viewerFields,
    usesPublic: compiler.usesPublic,
    explain() {
      const lines: string[] = ["group kinds"];
      for (const kind of kinds.values()) {
        const anchor = kind.anchor;
        const membership =
          anchor.t === "members"
            ? `${anchor.source}{${anchor.viewerField}=viewer${anchor.filter ? `, ${describe(anchor.filter)}` : ""}} → ${anchor.anchorModel}(${anchor.fk})`
            : anchor.t;
        lines.push(`  ${kind.id}  ←  ${membership}${kind.viewerFilter ? `  when ${describe(kind.viewerFilter)}` : ""}`);
      }
      lines.push("", "routing (row → groups)");
      const routeLine = (target: string, route: Route) => {
        const path = stepsDescription(route.steps);
        const anchor = route.userField ? `${path ? path + "." : ""}${route.userField}` : path || (kinds.get(route.kind)!.anchor.t === "members" ? "id" : "*");
        lines.push(`  ${target}  ${route.deny ? "⊘" : "→"}  ${route.kind}(${anchor})${route.guard ? `  if ${describe(route.guard)}` : ""}${route.deny ? "  (deny)" : ""}`);
      };
      for (const [model, list] of Object.entries(routes)) {
        for (const route of list) routeLine(model, route);
        for (const [field, fieldList] of Object.entries(fieldRoutes[model] ?? {})) for (const route of fieldList) routeLine(`${model}.${field}`, route);
      }
      lines.push("", "membership sources");
      for (const source of membershipSources) lines.push(`  ${source.model}.{${[...source.fields].join(",")}} → G actions for viewer ${source.viewerField}`);
      if (compiler.viewerFields.size) lines.push(`  viewer row.{${[...compiler.viewerFields].join(",")}} → G actions for that viewer`);
      lines.push("", "re-route watches");
      for (const w of watches) {
        if (w.fields.size === 0 && w.reverse.length === 0) continue;
        lines.push(`  ${w.model}.{${[...w.fields].join(",")}} → ${w.target}${w.reverse.length ? ` via ${w.reverse.map((r) => (r.t === "fwd" ? `${r.model}.${r.fk}` : `^${r.fk}`)).join(" → ")}` : " (self)"}`);
      }
      return lines.join("\n");
    },
  };
}

function dedupeWatches(watches: Watch[]): Watch[] {
  const byKey = new Map<string, Watch>();
  for (const w of watches) {
    const key = JSON.stringify([w.target, w.model, w.reverse]);
    const existing = byKey.get(key);
    if (!existing) byKey.set(key, { ...w, fields: new Set(w.fields) });
    else for (const f of w.fields) (existing.fields as Set<string>).add(f);
  }
  return [...byKey.values()];
}

export type { PathRef };
