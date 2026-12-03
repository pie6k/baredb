/**
 * The schema family and access rules the simulator draws from, and the one visibility function every party uses:
 * the oracle and the server evaluate it over the database, clients over their own copies (docs: sync-architecture.md,
 * §5.1 and §5.6). Visibility is a least fixpoint: rows passing a term without edges are roots, rows passing only
 * through edges must be reachable from a root.
 */

export type ModelName = "org" | "user" | "team" | "membership" | "project" | "share" | "issue" | "comment";
export type Value = string | boolean | null;
export interface Row {
  readonly id: string;
  readonly [column: string]: Value;
}

export interface Column {
  readonly name: string;
  readonly kind: "fk" | "user" | "bool" | "enum" | "text";
  readonly target?: ModelName;
  readonly nullable?: boolean;
  readonly onDelete?: "cascade" | "setNull";
  readonly values?: readonly string[];
  /** Read only through a field rule (`issue.note`). */
  readonly restricted?: boolean;
}

export const MODELS: readonly ModelName[] = ["org", "user", "team", "membership", "project", "share", "issue", "comment"];

export const COLUMNS: Readonly<Record<ModelName, readonly Column[]>> = {
  org: [{ name: "name", kind: "text" }],
  user: [{ name: "orgId", kind: "fk", target: "org" }, { name: "name", kind: "text" }],
  team: [
    { name: "orgId", kind: "fk", target: "org", onDelete: "cascade" },
    { name: "ownerId", kind: "user" },
    { name: "plan", kind: "enum", values: ["pro", "free"] },
    { name: "name", kind: "text" },
  ],
  membership: [
    { name: "teamId", kind: "fk", target: "team", onDelete: "cascade" },
    { name: "userId", kind: "user" },
  ],
  project: [
    { name: "teamId", kind: "fk", target: "team", onDelete: "cascade" },
    { name: "ownerId", kind: "user" },
    { name: "published", kind: "bool" },
    { name: "name", kind: "text" },
  ],
  share: [
    { name: "projectId", kind: "fk", target: "project", onDelete: "cascade" },
    { name: "userId", kind: "user" },
  ],
  issue: [
    { name: "teamId", kind: "fk", target: "team", onDelete: "cascade" },
    { name: "parentId", kind: "fk", target: "issue", nullable: true, onDelete: "setNull" },
    { name: "assigneeId", kind: "user", nullable: true },
    { name: "published", kind: "bool" },
    { name: "title", kind: "text" },
    { name: "note", kind: "text", restricted: true },
  ],
  comment: [
    { name: "issueId", kind: "fk", target: "issue", onDelete: "cascade" },
    { name: "authorId", kind: "user" },
    { name: "published", kind: "bool" },
    { name: "body", kind: "text" },
  ],
};

/** Columns whose old and new values the capture trigger records: everything rules, relations and load keys read. */
export const ROUTING: Readonly<Record<ModelName, readonly string[]>> = Object.fromEntries(
  MODELS.map((model) => [model, COLUMNS[model].filter((column) => column.kind !== "text").map((column) => column.name)]),
) as unknown as Record<ModelName, readonly string[]>;

export const USERS = ["u1", "u2", "u3"] as const;

export type Atom =
  | { readonly t: "own"; readonly kind: "user"; readonly column: string }
  | { readonly t: "ownId"; readonly kind: "team" | "project" | "org" }
  | { readonly t: "claim" }
  | { readonly t: "local"; readonly column: string; readonly value: Value }
  | { readonly t: "edge"; readonly column: string; readonly target: ModelName }
  | { readonly t: "parentCondition"; readonly column: string; readonly target: ModelName; readonly field: string; readonly value: Value };
export type Term = readonly Atom[];
export type Formula = readonly Term[];

export interface Plan {
  readonly version: number;
  readonly rules: Readonly<Record<ModelName, Formula>>;
  /** `issue.note`'s field rule. */
  readonly noteRule: Formula;
}

export type Data = Record<ModelName, Map<string, Row>>;

export function emptyData(): Data {
  return Object.fromEntries(MODELS.map((model) => [model, new Map<string, Row>()])) as unknown as Data;
}

export const CLAIM = "claim|staff";

/* ------------------------------------------------------------------------------------------------
 * Rule generation
 * ---------------------------------------------------------------------------------------------- */

const own = (column: string): Atom => ({ t: "own", kind: "user", column });
const edge = (column: string, target: ModelName): Atom => ({ t: "edge", column, target });

const CHOICES: Readonly<Record<ModelName, readonly Term[]>> = {
  org: [[{ t: "ownId", kind: "org" }], [{ t: "claim" }]],
  user: [[own("id")], [{ t: "claim" }], [edge("orgId", "org")]],
  team: [[{ t: "ownId", kind: "team" }], [own("ownerId")], [{ t: "claim" }], [edge("orgId", "org")]],
  membership: [[edge("teamId", "team")], [own("userId")]],
  project: [
    [edge("teamId", "team")],
    [own("ownerId")],
    [{ t: "ownId", kind: "project" }],
    [{ t: "local", column: "published", value: true }, edge("teamId", "team")],
    [{ t: "claim" }],
  ],
  share: [[edge("projectId", "project")], [own("userId")]],
  issue: [
    [edge("teamId", "team")],
    [own("assigneeId")],
    [edge("parentId", "issue")],
    [{ t: "local", column: "published", value: true }, edge("teamId", "team")],
    [edge("teamId", "team"), { t: "parentCondition", column: "teamId", target: "team", field: "plan", value: "pro" }],
    [{ t: "claim" }],
  ],
  comment: [[edge("issueId", "issue")], [own("authorId")], [{ t: "local", column: "published", value: true }, edge("issueId", "issue")]],
};

const NOTE_CHOICES: readonly Term[] = [
  [own("assigneeId")],
  [edge("teamId", "team"), { t: "parentCondition", column: "teamId", target: "team", field: "plan", value: "pro" }],
  [{ t: "claim" }],
];

export function randomPlan(random: Random, version: number): Plan {
  const pick = (terms: readonly Term[]): Formula => {
    const chosen = terms.filter(() => random.chance(0.5));
    return chosen.length ? chosen : [random.pick(terms)];
  };
  const rules = Object.fromEntries(MODELS.map((model) => [model, pick(CHOICES[model])])) as Record<ModelName, Formula>;
  return { version, rules, noteRule: pick(NOTE_CHOICES) };
}

/* ------------------------------------------------------------------------------------------------
 * Tokens
 * ---------------------------------------------------------------------------------------------- */

/** The tokens a viewer holds from data (claims come from the session). */
export function viewerTokens(data: Data, viewer: string): Set<string> {
  const tokens = new Set<string>([`user|${viewer}`]);
  const user = data.user.get(viewer);
  if (user?.orgId) tokens.add(`org|${user.orgId}`);
  for (const membership of data.membership.values()) if (membership.userId === viewer) tokens.add(`team|${membership.teamId}`);
  for (const share of data.share.values()) if (share.userId === viewer) tokens.add(`project|${share.projectId}`);
  return tokens;
}

/** The token an atom names for a row (own column, own id or claim), or null. */
function atomToken(atom: Atom, row: Row): string | null {
  if (atom.t === "own") return row[atom.column] == null ? null : `${atom.kind}|${row[atom.column]}`;
  if (atom.t === "ownId") return `${atom.kind}|${row.id}`;
  if (atom.t === "claim") return CLAIM;
  return null;
}

/** Every token any term of the row's rule names: who may receive actions of the row through its own facts. */
export function rowTokens(formula: Formula, row: Row | null): string[] {
  if (!row) return [];
  const out: string[] = [];
  for (const term of formula) for (const atom of term) {
    const token = atomToken(atom, row);
    if (token) out.push(token);
  }
  return out;
}

/**
 * Effective tokens: a set that every viewer able to read the row holds one of (an over-approximation of readers),
 * from current data. Edge-keys of a child's action are its parents' effective tokens.
 */
export function effectiveTokens(plan: Plan, data: Data, model: ModelName, row: Row, seen = new Set<string>()): Set<string> {
  const out = new Set<string>();
  const key = `${model}:${row.id}`;
  if (seen.has(key)) return out;
  seen.add(key);
  for (const term of plan.rules[model]) {
    if (!term.every((atom) => atom.t !== "local" || row[atom.column] === atom.value)) continue;
    const tokenAtom = term.find((atom) => atom.t === "own" || atom.t === "ownId" || atom.t === "claim");
    if (tokenAtom) {
      const token = atomToken(tokenAtom, row);
      if (token) out.add(token);
      continue;
    }
    const edgeAtom = term.find((atom): atom is Extract<Atom, { t: "edge" }> => atom.t === "edge");
    if (!edgeAtom) continue;
    const parentId = row[edgeAtom.column];
    const parent = parentId == null ? undefined : data[edgeAtom.target].get(String(parentId));
    if (parent) for (const token of effectiveTokens(plan, data, edgeAtom.target, parent, seen)) out.add(token);
  }
  return out;
}

/**
 * Who reads a row, exactly, as of `data`: alternatives of token sets a viewer must all hold (one per term, edges
 * expanded into the parent's readers). Computed once per action when the queue is drained; each recipient is then
 * checked by subset, never by a database read at send time. Cycles through edges contribute nothing (least fixpoint).
 */
export function readers(formula: Formula, plan: Plan, data: Data, row: Row, path: Set<string> = new Set()): string[][] {
  const out: string[][] = [];
  for (const term of formula) {
    let alternatives: string[][] = [[]];
    for (const atom of term) {
      if (atom.t === "local") {
        if (row[atom.column] !== atom.value) alternatives = [];
      } else if (atom.t === "edge" || atom.t === "parentCondition") {
        const parentId = row[atom.column];
        const parent = parentId == null ? undefined : data[atom.target].get(String(parentId));
        if (!parent) alternatives = [];
        else if (atom.t === "parentCondition") {
          if (parent[atom.field] !== atom.value) alternatives = [];
        } else {
          const key = `${atom.target}:${parent.id}`;
          if (path.has(key)) alternatives = [];
          else {
            path.add(key);
            const above = readers(plan.rules[atom.target], plan, data, parent, path);
            path.delete(key);
            alternatives = alternatives.flatMap((alternative) => above.map((parentTokens) => [...alternative, ...parentTokens]));
          }
        }
      } else {
        const token = atomToken(atom, row);
        alternatives = token ? alternatives.map((alternative) => [...alternative, token]) : [];
      }
      if (!alternatives.length) break;
    }
    out.push(...alternatives);
  }
  const unique = new Map(out.map((alternative) => [[...new Set(alternative)].sort().join(","), [...new Set(alternative)].sort()]));
  return [...unique.values()];
}

/* ------------------------------------------------------------------------------------------------
 * Visibility (least fixpoint)
 * ---------------------------------------------------------------------------------------------- */

export interface Visibility {
  readonly rows: Record<ModelName, Set<string>>;
  /** Issues whose `note` the viewer reads. */
  readonly notes: Set<string>;
  /** Rows kept only through a parent that isn't in `data` (clients: fetch it before deciding). */
  readonly pending: Set<string>;
}

export interface VisibilityOptions {
  /** Treat a parent absent from `data` as passing: for every row, or for the rows this returns true for (staged). */
  readonly absentParentPasses?: boolean | ((model: ModelName, id: string) => boolean);
  /** Mutant: evaluate each row against its parents' presence, not the fixpoint (cycles keep each other alive). */
  readonly greatestFixpoint?: boolean;
}

type Outcome = "pass" | "pending" | "fail";

let currentModel: ModelName | null = null;

function termOutcome(term: Term, row: Row, data: Data, tokens: ReadonlySet<string>, visible: Record<ModelName, Set<string>>, options: VisibilityOptions, pendingRows?: ReadonlySet<string>): Outcome {
  let pending = false;
  for (const atom of term) {
    switch (atom.t) {
      case "own":
      case "ownId":
      case "claim": {
        const token = atomToken(atom, row);
        if (!token || !tokens.has(token)) return "fail";
        break;
      }
      case "local":
        if (row[atom.column] !== atom.value) return "fail";
        break;
      case "edge":
      case "parentCondition": {
        const parentId = row[atom.column];
        if (parentId == null) return "fail";
        const parent = data[atom.target].get(String(parentId));
        if (!parent) {
          const passes = typeof options.absentParentPasses === "function" ? options.absentParentPasses(currentModel!, row.id) : options.absentParentPasses;
          if (!passes) return "fail";
          pending = true;
          break;
        }
        if (atom.t === "parentCondition") {
          if (parent[atom.field] !== atom.value) return "fail";
        } else if (options.greatestFixpoint ? false : !visible[atom.target].has(parent.id)) return "fail";
        // Held only through an uncertain parent: uncertain too.
        else if (pendingRows?.has(`${atom.target}:${parent.id}`)) pending = true;
        break;
      }
    }
  }
  return pending ? "pending" : "pass";
}

export function evaluate(plan: Plan, data: Data, tokens: ReadonlySet<string>, options: VisibilityOptions = {}): Visibility {
  const rows = Object.fromEntries(MODELS.map((model) => [model, new Set<string>()])) as unknown as Record<ModelName, Set<string>>;
  const pending = new Set<string>();
  if (options.greatestFixpoint) {
    // Every present row counts as visible to its children; a row passes on its own terms against that.
    const all = Object.fromEntries(MODELS.map((model) => [model, new Set(data[model].keys())])) as unknown as Record<ModelName, Set<string>>;
    for (const model of MODELS) for (const row of data[model].values()) {
      currentModel = model;
      const outcome = best(plan.rules[model].map((term) => termOutcome(term, row, data, tokens, all, { ...options, greatestFixpoint: false })));
      if (outcome !== "fail") rows[model].add(row.id);
      if (outcome === "pending") pending.add(`${model}:${row.id}`);
    }
  } else {
    let changed = true;
    while (changed) {
      changed = false;
      for (const model of MODELS) for (const row of data[model].values()) {
        const key = `${model}:${row.id}`;
        const visible = rows[model].has(row.id);
        // A pending row becomes certain once a term passes, whatever order rows are visited in.
        if (visible && !pending.has(key)) continue;
        currentModel = model;
        const outcome = best(plan.rules[model].map((term) => termOutcome(term, row, data, tokens, rows, options, pending)));
        if (outcome === "fail" || (visible && outcome === "pending")) continue;
        rows[model].add(row.id);
        if (outcome === "pending") pending.add(key);
        else pending.delete(key);
        changed = true;
      }
    }
  }
  const notes = new Set<string>();
  for (const id of rows.issue) {
    const row = data.issue.get(id)!;
    currentModel = "issue";
    const outcome = best(plan.noteRule.map((term) => termOutcome(term, row, data, tokens, rows, options)));
    if (outcome !== "fail") notes.add(id);
    if (outcome === "pending") pending.add(`issue:${id}`);
  }
  return { rows, notes, pending };
}

function best(outcomes: readonly Outcome[]): Outcome {
  if (outcomes.includes("pass")) return "pass";
  return outcomes.includes("pending") ? "pending" : "fail";
}

/**
 * Whether a formula holds for a row given only its routing values, the viewer's tokens and which parents the viewer
 * can read (the server's per-action decision: §5.4).
 */
export function holds(formula: Formula, routing: Row, data: Data, tokens: ReadonlySet<string>, visible: Record<ModelName, Set<string>>): boolean {
  return formula.some((term) => termOutcome(term, routing, data, tokens, visible, {}) === "pass");
}

/**
 * Whether some term holds on the row's own facts alone (own, own-id and claim tokens, local conditions), counting
 * edges and parent conditions as satisfied: the server's per-action decision (§5.4). Edges are judged by who
 * receives the action (edge keys) and by the client's own cascade, never by the parents' state at send time.
 */
export function holdsOwnFacts(formula: Formula, routing: Row, tokens: ReadonlySet<string>): boolean {
  return formula.some((term) =>
    term.every((atom) => {
      if (atom.t === "local") return routing[atom.column] === atom.value;
      if (atom.t === "edge" || atom.t === "parentCondition") return routing[atom.column] != null;
      const token = atomToken(atom, routing);
      return token !== null && tokens.has(token);
    }),
  );
}

/* ------------------------------------------------------------------------------------------------
 * Random
 * ---------------------------------------------------------------------------------------------- */

export class Random {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0 || 0x9e3779b9;
  }
  next(): number {
    // mulberry32
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(max: number): number {
    return Math.floor(this.next() * max);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!;
  }
}
