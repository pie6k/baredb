import { atomToken, best, termOutcome, type AccessEvaluation, type AccessPlan, type AccessRow, type AccessRowSource, type AccessViewer, type Atom, type EvaluateOptions, type Evaluation, type Term } from "./access";

/** `model:id`. */
type RowKey = string;

interface EdgeColumn {
  readonly column: string;
  readonly model: string;
}

/**
 * `evaluateRows` kept up to date incrementally. A change re-evaluates the rows it seeds and every row that reaches
 * them through edges (children, transitively), as the least fixpoint over that subset: rows outside it don't read
 * any row in it, so their outcome stands. Seeds are the rows that changed, appeared or left, and the rows naming a
 * token the viewer gained or lost. The result is the same as `evaluateRows` over the whole source.
 */
export class AccessState {
  readonly rows: Record<string, Set<string>>;
  readonly fields: Record<string, Map<string, Set<string>>>;
  readonly pending = new Set<RowKey>();
  /** Per model, the read term each visible row last passed (or was pending) on, and the rows by term. */
  private readonly passedOn: Record<string, Map<string, number>>;
  private readonly passedBy: Record<string, Map<number, Set<string>>>;
  /** Rows of the source evaluation found unreadable (until they leave it). */
  private readonly failed = new Set<RowKey>();
  /** Parents each row reaches through edge and parent atoms, and the reverse. */
  private readonly parentsOf = new Map<RowKey, readonly RowKey[]>();
  private readonly childrenOf = new Map<RowKey, Set<RowKey>>();
  private readonly edges: Readonly<Record<string, readonly EdgeColumn[]>>;
  private readonly models: readonly string[];

  constructor(readonly plan: AccessPlan) {
    this.models = Object.keys(plan.models);
    this.rows = Object.fromEntries(this.models.map((model) => [model, new Set<string>()]));
    this.fields = Object.fromEntries(this.models.map((model) => [model, new Map<string, Set<string>>()]));
    this.passedOn = Object.fromEntries(this.models.map((model) => [model, new Map<string, number>()]));
    this.passedBy = Object.fromEntries(this.models.map((model) => [model, new Map<number, Set<string>>()]));
    const edges: Record<string, EdgeColumn[]> = {};
    for (const model of this.models) {
      const seen = new Set<string>();
      const list: EdgeColumn[] = [];
      for (const term of termsOf(plan, model)) for (const atom of term.atoms) {
        if ((atom.type !== "edge" && atom.type !== "parent") || seen.has(`${atom.column}>${atom.model}`)) continue;
        seen.add(`${atom.column}>${atom.model}`);
        list.push({ column: atom.column, model: atom.model });
      }
      edges[model] = list;
    }
    this.edges = edges;
  }

  get evaluation(): AccessEvaluation {
    return { rows: this.rows, fields: this.fields, pending: this.pending };
  }

  /** Evaluates every row of `source`; returns every row key it holds. */
  full(source: AccessRowSource, viewer: AccessViewer, options: EvaluateOptions): Set<RowKey> {
    for (const model of this.models) {
      this.rows[model]!.clear();
      this.fields[model]!.clear();
    }
    this.pending.clear();
    this.failed.clear();
    for (const model of this.models) {
      this.passedOn[model]!.clear();
      this.passedBy[model]!.clear();
    }
    this.parentsOf.clear();
    this.childrenOf.clear();
    const all = new Set<RowKey>();
    for (const model of this.models) for (const row of source.rows(model)) {
      const key = `${model}:${String(row.id)}`;
      all.add(key);
      this.index(key, model, row);
    }
    this.fixpoint(all, source, viewer, options);
    return all;
  }

  /**
   * Re-evaluates the seeds and the rows reaching them through edges; returns those rows (the only ones whose
   * visibility or readable fields may have changed). `fieldsOnly` rows keep their visibility and get their restricted
   * fields evaluated again (rows a gained token can't hide).
   */
  update(seeds: Iterable<RowKey>, source: AccessRowSource, viewer: AccessViewer, options: EvaluateOptions, fieldsOnly: Iterable<RowKey> = []): Set<RowKey> {
    const affected = new Set<RowKey>();
    const queue: RowKey[] = [];
    for (const key of seeds) {
      const [model, id] = splitKey(key);
      this.index(key, model, source.get(model, id) ?? null);
      queue.push(key);
    }
    while (queue.length) {
      const key = queue.pop()!;
      if (affected.has(key)) continue;
      affected.add(key);
      const children = this.childrenOf.get(key);
      if (children) for (const child of children) if (!affected.has(child)) queue.push(child);
    }
    for (const key of affected) {
      const [model, id] = splitKey(key);
      this.rows[model]?.delete(id);
      this.fields[model]?.delete(id);
      this.pending.delete(key);
      this.failed.delete(key);
      this.unpass(model, id);
    }
    this.fixpoint(affected, source, viewer, options);
    const evaluation: Evaluation = { source, viewer, visible: this.rows, options };
    for (const key of fieldsOnly) {
      if (affected.has(key)) continue;
      const [model, id] = splitKey(key);
      const row = source.get(model, id);
      if (!row || !this.rows[model]?.has(id)) continue;
      this.evaluateFields(model, id, row, evaluation);
      affected.add(key);
    }
    return affected;
  }

  /**
   * Rows whose outcome a token change may change. A lost token: visible rows that passed on a term naming it, and
   * rows whose restricted fields name it. A gained one (unless a deny names it): rows still pending, and the fields.
   * `fieldsOnly` collects visible rows whose fields alone need evaluating again.
   */
  tokenSeeds(source: AccessRowSource, gained: ReadonlySet<string>, lost: ReadonlySet<string>, fieldsOnly: Set<RowKey>): Set<RowKey> {
    const seeds = new Set<RowKey>();
    if (!gained.size && !lost.size) return seeds;
    const changed = valuesByKind([...gained, ...lost]);
    const lostByKind = valuesByKind(lost);
    const gainedByKind = valuesByKind(gained);
    // Rows not (or not certainly) visible: any change of a token they name may change them.
    const uncertain = new Map<string, string[]>();
    for (const key of [...this.pending, ...this.failed]) {
      const [model, id] = splitKey(key);
      const list = uncertain.get(model);
      if (list) list.push(id);
      else uncertain.set(model, [id]);
    }
    for (const model of this.models) {
      const access = this.plan.models[model]!;
      const readMatchers = access.read.map((term) => matchers(term.atoms, changed));
      const fieldMatchers = matchers(Object.values(access.fields).flat().flatMap((term) => term.atoms), changed);
      const anyRead = readMatchers.flat();
      if (!anyRead.length && !fieldMatchers.length) continue;
      const prefix = `${model}:`;
      for (const id of uncertain.get(model) ?? []) {
        const row = source.get(model, id);
        if (row && matchesAny(anyRead, row)) seeds.add(prefix + id);
      }
      // Visible rows: a lost token matters where it is part of the term they passed on.
      if (lost.size) {
        access.read.forEach((term, index) => {
          const named = matchers(term.atoms.filter((atom) => atom.type !== "deny"), lostByKind);
          if (!named.length) return;
          for (const id of this.passedBy[model]!.get(index) ?? []) {
            const row = source.get(model, id);
            if (row && matchesAny(named, row)) seeds.add(prefix + id);
          }
        });
      }
      // A gained token a deny names can hide visible rows; restricted fields can change on any change.
      const denied = access.read.flatMap((term) => matchers(term.atoms.filter((atom) => atom.type === "deny"), gainedByKind));
      if (!denied.length && !fieldMatchers.length) continue;
      const visible = this.rows[model]!;
      for (const row of source.rows(model)) {
        const id = String(row.id);
        if (!visible.has(id) || seeds.has(prefix + id)) continue;
        if (denied.length && matchesAny(denied, row)) seeds.add(prefix + id);
        else if (fieldMatchers.length && matchesAny(fieldMatchers, row)) fieldsOnly.add(prefix + id);
      }
    }
    return seeds;
  }


  hasChildren(key: RowKey): boolean {
    return (this.childrenOf.get(key)?.size ?? 0) > 0;
  }

  /** Rows that left the source: their edges no longer count (their visibility was already evaluated). */
  forget(keys: Iterable<RowKey>) {
    for (const key of keys) {
      const [model] = splitKey(key);
      this.index(key, model, null);
    }
  }


  private fixpoint(keys: Set<RowKey>, source: AccessRowSource, viewer: AccessViewer, options: EvaluateOptions) {
    const evaluation: Evaluation = { source, viewer, visible: this.rows, options };
    const candidates: { key: RowKey; model: string; id: string; row: AccessRow }[] = [];
    for (const key of keys) {
      const [model, id] = splitKey(key);
      if (!this.plan.models[model]) continue;
      const row = source.get(model, id);
      if (row) candidates.push({ key, model, id, row });
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const { key, model, id, row } of candidates) {
        const visible = this.rows[model]!.has(id);
        if (visible && !this.pending.has(key)) continue;
        const terms = this.plan.models[model]!.read;
        let outcome: "pass" | "pending" | "fail" = "fail";
        let on = -1;
        for (let index = 0; index < terms.length; index++) {
          const result = termOutcome(terms[index]!, model, row, evaluation, this.pending);
          if (result === "pass") {
            outcome = "pass";
            on = index;
            break;
          }
          if (result === "pending" && outcome === "fail") {
            outcome = "pending";
            on = index;
          }
        }
        if (outcome === "fail" || (visible && outcome === "pending")) continue;
        this.rows[model]!.add(id);
        this.unpass(model, id);
        this.passedOn[model]!.set(id, on);
        let byTerm = this.passedBy[model]!.get(on);
        if (!byTerm) this.passedBy[model]!.set(on, (byTerm = new Set()));
        byTerm.add(id);
        if (outcome === "pending") this.pending.add(key);
        else this.pending.delete(key);
        changed = true;
      }
    }
    for (const { key, model, id, row } of candidates) {
      if (this.rows[model]!.has(id)) this.evaluateFields(model, id, row, evaluation);
      else this.failed.add(key);
    }
  }

  private unpass(model: string, id: string) {
    const term = this.passedOn[model]?.get(id);
    if (term === undefined) return;
    this.passedOn[model]!.delete(id);
    this.passedBy[model]!.get(term)?.delete(id);
  }

  private evaluateFields(model: string, id: string, row: AccessRow, evaluation: Evaluation) {
    const restricted = Object.entries(this.plan.models[model]!.fields);
    if (!restricted.length) return;
    let readable: Set<string> | null = null;
    for (const [field, terms] of restricted) {
      const outcome = best(terms.map((term) => termOutcome(term, model, row, evaluation)));
      if (outcome !== "fail") (readable ??= new Set()).add(field);
      if (outcome === "pending") this.pending.add(`${model}:${id}`);
    }
    if (readable) this.fields[model]!.set(id, readable);
    else this.fields[model]!.delete(id);
  }

  /** Records the parents `row` reaches through edges (none when it is gone). */
  private index(key: RowKey, model: string, row: AccessRow | null) {
    const previous = this.parentsOf.get(key);
    if (previous) for (const parent of previous) this.childrenOf.get(parent)?.delete(key);
    if (!row) this.failed.delete(key);
    const edges = this.edges[model];
    if (!row || !edges?.length) {
      this.parentsOf.delete(key);
      return;
    }
    const parents: RowKey[] = [];
    for (const edge of edges) {
      const value = row[edge.column];
      if (value == null) continue;
      const parent = `${edge.model}:${String(value)}`;
      parents.push(parent);
      let children = this.childrenOf.get(parent);
      if (!children) this.childrenOf.set(parent, (children = new Set()));
      children.add(key);
    }
    this.parentsOf.set(key, parents);
  }
}

function termsOf(plan: AccessPlan, model: string): Term[] {
  const access = plan.models[model]!;
  return [...access.read, ...Object.values(access.fields).flat()];
}

function splitKey(key: RowKey): [string, string] {
  const colon = key.indexOf(":");
  return [key.slice(0, colon), key.slice(colon + 1)];
}

/** Token values by kind (`*` for kinds without a value). */
function valuesByKind(tokens: Iterable<string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const token of tokens) {
    const bar = token.lastIndexOf("|");
    const kind = bar < 0 ? token : token.slice(0, bar);
    const value = bar < 0 ? "" : token.slice(bar + 1);
    let values = out.get(kind);
    if (!values) out.set(kind, (values = new Set()));
    values.add(value);
  }
  return out;
}

/** Matches rows whose `column` holds one of `values`; `values: null` matches every row. */
interface Matcher {
  readonly column: string;
  readonly values: ReadonlySet<string> | null;
}

/** For each atom (or the token a deny names) that can name one of the tokens: which rows it names them for. */
function matchers(atoms: readonly Atom[], tokens: ReadonlyMap<string, ReadonlySet<string>>): Matcher[] {
  const out: Matcher[] = [];
  for (const atom of atoms) {
    const target = atom.type === "deny" ? atom.token : atom;
    switch (target.type) {
      case "token":
      case "fkToken": {
        const values = tokens.get(target.kind);
        if (values) out.push({ column: target.column, values });
        break;
      }
      case "id": {
        const values = tokens.get(target.kind);
        if (values) out.push({ column: "id", values });
        break;
      }
      case "global":
      case "claim":
      case "public":
      case "authenticated": {
        const named = atomToken(target, {});
        if (!named) break;
        const bar = named.lastIndexOf("|");
        if (tokens.get(named.slice(0, bar))?.has(named.slice(bar + 1))) out.push({ column: "id", values: null });
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function matchesAny(list: readonly Matcher[], row: AccessRow): boolean {
  for (const matcher of list) {
    if (!matcher.values) return true;
    const value = row[matcher.column];
    if (value != null && matcher.values.has(String(value))) return true;
  }
  return false;
}

