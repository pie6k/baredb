import { hashString, stableStringify } from "@clientdb/schema";

/**
 * The access plan: every read rule and restricted-field rule compiled into terms (alternatives) of atoms, shared by
 * the server and clients (docs: sync-architecture.md §5.1). A row's tokens come from its own columns and the plan; a
 * viewer holds tokens (`kind|value`) computed by the server. Visibility is a least fixpoint: rows passing a term
 * without edges are roots, rows passing only through edges must be reachable from a root.
 *
 * Token strings:
 * - `user|<id>`: the viewer's own id (own-column equality with `$.viewer.id`);
 * - `<kind>|<value>`: a viewer-side kind (membership, `defineRule` group, explicit group) anchored at a row id or a
 *   foreign key value;
 * - `<kind>|*`: a global viewer-side kind (an unanchored explicit group, a condition on the viewer's own row);
 * - `claim:<name>|*`: a yes-or-no session claim; `claim:<name>|<value>`: each value of a session claim (`$.claims.x`
 *   compared with a column names `claim:<name>|row[column]`, a `token` atom);
 * - `public|*`: every session, anonymous ones included;
 * - `authenticated|*`: every signed-in session.
 *
 * In `readers`, a token prefixed with `!` must be missing (a deny).
 */

export type Scalar = string | number | boolean | null;

/** A comparison with the viewer's id (only true when a viewer is signed in). */
export interface ViewerIdValue {
  readonly viewerId: true;
}

/** A condition over one row's columns: `isNull` is `eq null`, `notNull` is `ne null`, a boolean field is `eq true`. */
export type Cond =
  | { readonly t: "eq" | "ne"; readonly field: string; readonly value: Scalar | ViewerIdValue }
  | { readonly t: "in" | "nin"; readonly field: string; readonly values: readonly Scalar[] }
  | { readonly t: "and" | "or"; readonly items: readonly Cond[] };

/** An atom naming a token the viewer must hold (or, under `deny`, must not hold). */
export type TokenRef =
  /** `${kind}|${row[column]}`; equality with the viewer's id is kind `user`. */
  | { readonly t: "token"; readonly kind: string; readonly column: string }
  /** `${kind}|${row.id}`, granted viewer-side (a membership through an inverse relation of the row, an explicit group). */
  | { readonly t: "id"; readonly kind: string }
  /** `${kind}|${row[column]}`, granted viewer-side and anchored at the row's own foreign key (`isMember(row.team)`). */
  | { readonly t: "fkToken"; readonly kind: string; readonly column: string }
  /** `${kind}|*`: a viewer-side kind anchored at nothing (an unanchored explicit group, a condition on the viewer's row). */
  | { readonly t: "global"; readonly kind: string }
  | { readonly t: "claim"; readonly name: string };

export type Atom =
  | TokenRef
  | { readonly t: "public" }
  | { readonly t: "authenticated" }
  /** Holds when the viewer lacks the token. */
  | { readonly t: "deny"; readonly token: TokenRef }
  /** A condition over the row's own non-restricted columns. */
  | { readonly t: "local"; readonly condition: Cond }
  /** `$.canRead(row.relation)`: the parent `model` row that `column` points at is visible. */
  | { readonly t: "edge"; readonly relation: string; readonly column: string; readonly model: string }
  /** A condition on the parent's columns (it may compare with the viewer's id); the term also has `edge(relation)`. */
  | { readonly t: "parent"; readonly relation: string; readonly column: string; readonly model: string; readonly condition: Cond };

export interface Term {
  readonly atoms: readonly Atom[];
  /** The rule's branch label or name, for explanations. */
  readonly name?: string;
}

export interface ModelAccess {
  readonly read: readonly Term[];
  /** Restricted fields: readable when the row is and one of the field's terms holds. */
  readonly fields: Readonly<Record<string, readonly Term[]>>;
}

export interface AccessPlan {
  readonly hash: string;
  readonly models: Readonly<Record<string, ModelAccess>>;
}

export type AccessRow = Readonly<Record<string, unknown>>;

/** The rows an evaluation reads: every row of a model, and one row by id. */
export interface AccessRowSource {
  rows(model: string): Iterable<AccessRow>;
  get(model: string, id: string): AccessRow | undefined;
}

export const PUBLIC_TOKEN = "public|*";
export const AUTHENTICATED_TOKEN = "authenticated|*";
const DENIED = "!";

export function accessPlan(models: Readonly<Record<string, ModelAccess>>): AccessPlan {
  return { hash: hashString(stableStringify(models)), models };
}

export function token(kind: string, value: unknown): string {
  return `${kind}|${String(value)}`;
}

export function userToken(viewerId: string): string {
  return token("user", viewerId);
}

/** The token kind of a claim's values: rules comparing a column with `$.claims.<name>` name it. */
export function claimKind(name: string): string {
  return `claim:${name}`;
}

/** A yes-or-no claim's token (`claim:<name>|*`), or the token of one value of a claim (`claim:<name>|<value>`). */
export function claimToken(name: string, value = "*"): string {
  return token(claimKind(name), value);
}

/**
 * A session's claims as the server verified them: `true` for a yes-or-no claim, a value, or a list of values. Claims
 * the session callback didn't set (false, null, an empty list) are absent.
 */
export type SessionClaims = Readonly<Record<string, true | string | readonly string[]>>;

/** The tokens a session's claims give: `claim:<name>|*` per yes-or-no claim, `claim:<name>|<value>` per value. */
export function claimTokens(claims: SessionClaims): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(claims)) {
    if (value === true) out.push(claimToken(name));
    else for (const each of typeof value === "string" ? [value] : value) out.push(claimToken(name, each));
  }
  return out;
}

/** The tokens every viewer holds from its session alone; the server adds the viewer-side kinds. */
export function sessionTokens(viewerId: string | null, claims: SessionClaims = {}): string[] {
  const out = [PUBLIC_TOKEN];
  if (viewerId !== null) out.push(AUTHENTICATED_TOKEN, userToken(viewerId));
  out.push(...claimTokens(claims));
  return out;
}

/** The token an atom names for a row, or null (a null column names none; other atoms name none). */
export function atomToken(atom: Atom, row: AccessRow): string | null {
  switch (atom.t) {
    case "token":
    case "fkToken":
      return row[atom.column] == null ? null : token(atom.kind, row[atom.column]);
    case "id":
      return token(atom.kind, row.id);
    case "global":
      return token(atom.kind, "*");
    case "claim":
      return claimToken(atom.name);
    case "public":
      return PUBLIC_TOKEN;
    case "authenticated":
      return AUTHENTICATED_TOKEN;
    default:
      return null;
  }
}

/** Every token any of the terms names for the row: who may receive actions of the row through its own facts. */
export function termTokens(terms: readonly Term[], row: AccessRow | null): string[] {
  if (!row) return [];
  const out: string[] = [];
  for (const term of terms) for (const atom of term.atoms) {
    const named = atomToken(atom, row);
    if (named) out.push(named);
  }
  return out;
}

/** Every token of the model's read and field terms for the row. */
export function rowTokens(plan: AccessPlan, model: string, row: AccessRow | null): string[] {
  const access = plan.models[model];
  if (!access) return [];
  return [...termTokens(access.read, row), ...Object.values(access.fields).flatMap((terms) => termTokens(terms, row))];
}

function sameValue(left: unknown, right: unknown): boolean {
  return (left ?? null) === right;
}

/**
 * Whether a condition holds for a row. Comparisons with the viewer's id fail without a viewer (`null`) and count as
 * holding when the viewer is unknown (`undefined`).
 */
export function conditionHolds(condition: Cond, row: AccessRow, viewerId: string | null | undefined): boolean {
  switch (condition.t) {
    case "eq":
    case "ne": {
      const value = condition.value;
      if (value !== null && typeof value === "object") {
        if (viewerId === undefined) return true;
        if (viewerId === null) return false;
        return sameValue(row[condition.field], viewerId) === (condition.t === "eq");
      }
      return sameValue(row[condition.field], value) === (condition.t === "eq");
    }
    case "in":
    case "nin":
      return condition.values.some((value) => sameValue(row[condition.field], value)) === (condition.t === "in");
    case "and":
      return condition.items.every((item) => conditionHolds(item, row, viewerId));
    case "or":
      return condition.items.some((item) => conditionHolds(item, row, viewerId));
  }
}

/** Token alternatives under which a condition holds for a row: `[]` never, `[[]]` for everyone. */
function conditionReaders(condition: Cond, row: AccessRow): string[][] {
  switch (condition.t) {
    case "eq":
    case "ne": {
      const value = condition.value;
      if (value === null || typeof value !== "object") return conditionHolds(condition, row, undefined) ? [[]] : [];
      const column = row[condition.field];
      if (condition.t === "eq") return column == null ? [] : [[userToken(String(column))]];
      return column == null ? [[AUTHENTICATED_TOKEN]] : [[AUTHENTICATED_TOKEN, DENIED + userToken(String(column))]];
    }
    case "in":
    case "nin":
      return conditionHolds(condition, row, undefined) ? [[]] : [];
    case "and":
      return condition.items.reduce<string[][]>((alternatives, item) => cross(alternatives, conditionReaders(item, row)), [[]]);
    case "or":
      return condition.items.flatMap((item) => conditionReaders(item, row));
  }
}

function cross(left: readonly string[][], right: readonly string[][]): string[][] {
  return left.flatMap((alternative) => right.map((other) => [...alternative, ...other]));
}

/**
 * Effective tokens: a set that every viewer able to read the row holds one of (an over-approximation of readers),
 * from current data. Edge keys of a child's action are its parents' effective tokens.
 */
export function effectiveTokens(plan: AccessPlan, source: AccessRowSource, model: string, row: AccessRow, seen = new Set<string>()): Set<string> {
  const out = new Set<string>();
  const key = `${model}:${String(row.id)}`;
  if (seen.has(key)) return out;
  seen.add(key);
  for (const term of plan.models[model]?.read ?? []) {
    if (!term.atoms.every((atom) => atom.t !== "local" || conditionHolds(atom.condition, row, undefined))) continue;
    const tokenAtom = term.atoms.find(isTokenAtom);
    if (tokenAtom) {
      const named = atomToken(tokenAtom, row);
      if (named) out.add(named);
      continue;
    }
    const edge = term.atoms.find((atom): atom is Extract<Atom, { t: "edge" }> => atom.t === "edge");
    if (!edge) continue;
    const parentId = row[edge.column];
    const parent = parentId == null ? undefined : source.get(edge.model, String(parentId));
    if (parent) for (const named of effectiveTokens(plan, source, edge.model, parent, seen)) out.add(named);
  }
  return out;
}

function isTokenAtom(atom: Atom): boolean {
  switch (atom.t) {
    case "token":
    case "id":
    case "fkToken":
    case "global":
    case "claim":
    case "public":
    case "authenticated":
      return true;
    default:
      return false;
  }
}

/**
 * Who reads a row, exactly, as of `source`: alternatives of tokens a viewer must all hold (`!token`: must not hold),
 * one per term, edges expanded into the parent's readers. Computed once per action when the queue is drained; each
 * recipient is then checked with `isReader`, never by a database read at send time. Cycles through edges contribute
 * nothing (least fixpoint).
 */
export function readers(plan: AccessPlan, terms: readonly Term[], source: AccessRowSource, row: AccessRow, path: Set<string> = new Set()): string[][] {
  const out: string[][] = [];
  for (const term of terms) {
    let alternatives: string[][] = [[]];
    for (const atom of term.atoms) {
      if (atom.t === "local") {
        alternatives = cross(alternatives, conditionReaders(atom.condition, row));
      } else if (atom.t === "edge" || atom.t === "parent") {
        const parentId = row[atom.column];
        const parent = parentId == null ? undefined : source.get(atom.model, String(parentId));
        if (!parent) alternatives = [];
        else if (atom.t === "parent") {
          alternatives = cross(alternatives, conditionReaders(atom.condition, parent));
        } else {
          const key = `${atom.model}:${String(parent.id)}`;
          if (path.has(key)) alternatives = [];
          else {
            path.add(key);
            const above = readers(plan, plan.models[atom.model]?.read ?? [], source, parent, path);
            path.delete(key);
            alternatives = cross(alternatives, above);
          }
        }
      } else if (atom.t === "deny") {
        const denied = atomToken(atom.token, row);
        if (denied) alternatives = alternatives.map((alternative) => [...alternative, DENIED + denied]);
      } else {
        const named = atomToken(atom, row);
        alternatives = named ? alternatives.map((alternative) => [...alternative, named]) : [];
      }
      if (!alternatives.length) break;
    }
    out.push(...alternatives);
  }
  const unique = new Map(out.map((alternative) => [[...new Set(alternative)].sort().join(","), [...new Set(alternative)].sort()]));
  return [...unique.values()];
}

/** Whether a viewer with these tokens is among the readers. */
export function isReader(alternatives: readonly (readonly string[])[], tokens: ReadonlySet<string>): boolean {
  return alternatives.some((alternative) => alternative.every((required) => (required.startsWith(DENIED) ? !tokens.has(required.slice(1)) : tokens.has(required))));
}

/**
 * Whether some term holds on the row's own facts alone (tokens, denies and local conditions), counting edges and
 * parent conditions as satisfied when the row points at a parent: the server's per-action decision (§5.4). Edges are
 * judged by who receives the action (edge keys) and by the client's own cascade, never by the parents' state at
 * send time.
 */
export function holdsOwnFacts(terms: readonly Term[], routing: AccessRow, tokens: ReadonlySet<string>, viewerId: string | null = null): boolean {
  return terms.some((term) =>
    term.atoms.every((atom) => {
      if (atom.t === "local") return conditionHolds(atom.condition, routing, viewerId);
      if (atom.t === "edge" || atom.t === "parent") return routing[atom.column] != null;
      if (atom.t === "deny") {
        const denied = atomToken(atom.token, routing);
        return denied === null || !tokens.has(denied);
      }
      const named = atomToken(atom, routing);
      return named !== null && tokens.has(named);
    }),
  );
}

/* ------------------------------------------------------------------------------------------------
 * Visibility (least fixpoint)
 * ---------------------------------------------------------------------------------------------- */

export interface AccessViewer {
  readonly id: string | null;
  readonly tokens: ReadonlySet<string>;
}

export interface AccessEvaluation {
  /** Visible row ids per model of the plan. */
  readonly rows: Readonly<Record<string, Set<string>>>;
  /** Per model, the restricted fields the viewer reads of each visible row (rows reading none are absent). */
  readonly fields: Readonly<Record<string, Map<string, Set<string>>>>;
  /** `model:id` of rows kept only through a parent that isn't in the source (clients: fetch it before deciding). */
  readonly pending: Set<string>;
}

export interface EvaluateOptions {
  /** Treat a parent absent from the source as passing: for every row, or for the rows this returns true for. */
  readonly absentParentPasses?: boolean | ((model: string, id: string) => boolean);
  /** Parents known gone for this row (deleted, or out of reach): edges to them fail even where absent parents pass. */
  readonly knownAbsent?: (model: string, id: string, childModel: string, childId: string) => boolean;
}

export type Outcome = "pass" | "pending" | "fail";

export interface Evaluation {
  readonly source: AccessRowSource;
  readonly viewer: AccessViewer;
  readonly visible: Readonly<Record<string, Set<string>>>;
  readonly options: EvaluateOptions;
}

export function termOutcome(term: Term, model: string, row: AccessRow, evaluation: Evaluation, pendingRows?: ReadonlySet<string>): Outcome {
  const { source, viewer, visible, options } = evaluation;
  let pending = false;
  for (const atom of term.atoms) {
    switch (atom.t) {
      case "local":
        if (!conditionHolds(atom.condition, row, viewer.id)) return "fail";
        break;
      case "deny": {
        const denied = atomToken(atom.token, row);
        if (denied !== null && viewer.tokens.has(denied)) return "fail";
        break;
      }
      case "edge":
      case "parent": {
        const parentId = row[atom.column];
        if (parentId == null) return "fail";
        const parent = source.get(atom.model, String(parentId));
        if (!parent) {
          if (options.knownAbsent?.(atom.model, String(parentId), model, String(row.id))) return "fail";
          const passes = typeof options.absentParentPasses === "function" ? options.absentParentPasses(model, String(row.id)) : options.absentParentPasses;
          if (!passes) return "fail";
          pending = true;
          break;
        }
        if (atom.t === "parent") {
          if (!conditionHolds(atom.condition, parent, viewer.id)) return "fail";
        } else if (!visible[atom.model]?.has(String(parent.id))) return "fail";
        // Held only through an uncertain parent: uncertain too.
        else if (pendingRows?.has(`${atom.model}:${String(parent.id)}`)) pending = true;
        break;
      }
      default: {
        const named = atomToken(atom, row);
        if (!named || !viewer.tokens.has(named)) return "fail";
      }
    }
  }
  return pending ? "pending" : "pass";
}

export function best(outcomes: readonly Outcome[]): Outcome {
  if (outcomes.includes("pass")) return "pass";
  return outcomes.includes("pending") ? "pending" : "fail";
}

/**
 * The rows and restricted fields a viewer reads in `source`, as the least fixpoint of the plan's terms: a row is
 * visible once a term passes or is pending, and a pending row becomes certain once a term passes (whatever order the
 * rows are visited in).
 */
export function evaluateRows(plan: AccessPlan, source: AccessRowSource, viewer: AccessViewer, options: EvaluateOptions = {}): AccessEvaluation {
  const models = Object.keys(plan.models);
  const rows = Object.fromEntries(models.map((model) => [model, new Set<string>()])) as Record<string, Set<string>>;
  const pending = new Set<string>();
  const evaluation: Evaluation = { source, viewer, visible: rows, options };
  let changed = true;
  while (changed) {
    changed = false;
    for (const model of models) for (const row of source.rows(model)) {
      const id = String(row.id);
      const key = `${model}:${id}`;
      const visible = rows[model]!.has(id);
      if (visible && !pending.has(key)) continue;
      const outcome = best(plan.models[model]!.read.map((term) => termOutcome(term, model, row, evaluation, pending)));
      if (outcome === "fail" || (visible && outcome === "pending")) continue;
      rows[model]!.add(id);
      if (outcome === "pending") pending.add(key);
      else pending.delete(key);
      changed = true;
    }
  }
  const fields = Object.fromEntries(models.map((model) => [model, new Map<string, Set<string>>()])) as Record<string, Map<string, Set<string>>>;
  for (const model of models) {
    const restricted = Object.entries(plan.models[model]!.fields);
    if (!restricted.length) continue;
    for (const id of rows[model]!) {
      const row = source.get(model, id)!;
      for (const [field, terms] of restricted) {
        const outcome = best(terms.map((term) => termOutcome(term, model, row, evaluation)));
        if (outcome !== "fail") {
          const readable = fields[model]!.get(id) ?? new Set<string>();
          fields[model]!.set(id, readable.add(field));
        }
        if (outcome === "pending") pending.add(`${model}:${id}`);
      }
    }
  }
  return { rows, fields, pending };
}
