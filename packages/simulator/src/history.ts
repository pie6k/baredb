import { Client } from "./client";
import { COLUMNS, MODELS, Random, USERS, randomPlan, viewerTokens, type ModelName, type Row, type Value } from "./model";
import type { Variant } from "./variants";
import { Violation, World } from "./world";

/**
 * One random history: a random plan and dataset, concurrent transactions interleaved statement by statement,
 * drains of random size, clients connecting, pulling, loading, evicting and going offline, log pruning and plan
 * changes, then quiescence and the oracle (docs/sync-architecture.md, §1 invariants).
 */

export interface HistoryOptions {
  readonly seed: number;
  readonly variant?: Variant;
  readonly steps?: number;
  readonly trace?: boolean;
}

export interface HistoryResult {
  readonly ok: boolean;
  readonly seed: number;
  readonly error?: string;
  readonly trace?: string[];
  readonly stats: { readonly actions: number; readonly messages: number; readonly txns: number; readonly faults: boolean };
}

const MUTABLE: readonly ModelName[] = ["team", "membership", "project", "share", "issue", "comment"];

export class Sim {
  readonly random: Random;
  readonly world: World;
  readonly clients: Client[] = [];
  readonly trace: string[] | null;
  private readonly txnStatements = new Map<number, number>();
  private counter = 100;
  readonly faults: boolean;
  txns = 0;

  constructor(
    readonly seed: number,
    readonly variant: Variant = "correct",
    trace = false,
  ) {
    this.random = new Random(seed);
    this.trace = trace ? [] : null;
    this.faults = this.random.chance(0.1);
    this.world = new World(randomPlan(this.random, 1), variant, 1 + this.random.int(4));
    this.seedData();
    const clientCount = 1 + this.random.int(3);
    for (let index = 0; index < clientCount; index++) {
      const viewer = this.random.pick(USERS);
      const session = { viewer, staff: this.random.chance(0.15) };
      const mode = this.random.chance(0.6) ? "all" : "lazy";
      const client = new Client(`c${index}`, session, mode, this.world, variant);
      if (trace) client.onLog = (line) => this.log(line);
      this.clients.push(client);
    }
    this.log(`plan ${JSON.stringify(this.world.plan)}`);
    this.log(`clients ${this.clients.map((client) => `${client.name}=${client.session.viewer}${client.session.staff ? "+staff" : ""}/${client.mode}`).join(" ")} bulkRows=${this.world.bulkRows} faults=${this.faults}`);
  }

  log(line: string) {
    this.trace?.push(line);
  }

  private id(model: ModelName): string {
    return `${model[0]}${this.counter++}`;
  }

  private seedData() {
    const w = this.world;
    const r = this.random;
    w.seed("org", { id: "o1", name: "Org 1" });
    w.seed("org", { id: "o2", name: "Org 2" });
    for (const user of USERS) w.seed("user", { id: user, orgId: r.pick(["o1", "o2"]), name: user });
    const teams = ["t1", "t2", "t3"];
    for (const team of teams) w.seed("team", { id: team, orgId: r.pick(["o1", "o2"]), ownerId: r.pick(USERS), plan: r.pick(["pro", "free"]), name: team });
    for (let index = 0; index < 1 + r.int(4); index++) w.seed("membership", { id: `m${index}`, teamId: r.pick(teams), userId: r.pick(USERS) });
    const projects = ["p1", "p2"];
    for (const project of projects) w.seed("project", { id: project, teamId: r.pick(teams), ownerId: r.pick(USERS), published: r.chance(0.5), name: project });
    for (let index = 0; index < r.int(3); index++) w.seed("share", { id: `s${index}`, projectId: r.pick(projects), userId: r.pick(USERS) });
    const issues: string[] = [];
    for (let index = 0; index < 2 + r.int(4); index++) {
      const id = `i${index}`;
      w.seed("issue", { id, teamId: r.pick(teams), parentId: issues.length && r.chance(0.4) ? r.pick(issues) : null, assigneeId: r.chance(0.7) ? r.pick(USERS) : null, published: r.chance(0.5), title: `title ${index}`, note: `note ${index}` });
      issues.push(id);
    }
    for (let index = 0; index < r.int(5); index++) w.seed("comment", { id: `c${index}`, issueId: r.pick(issues), authorId: r.pick(USERS), published: r.chance(0.5), body: `body ${index}` });
    w.initTokens();
  }

  /* ----------------------------------------------------------------------------------------------
   * Random statements
   * -------------------------------------------------------------------------------------------- */

  private randomValue(model: ModelName, column: (typeof COLUMNS)[ModelName][number], rows: (model: ModelName) => Row[]): Value {
    const r = this.random;
    switch (column.kind) {
      case "fk": {
        const targets = rows(column.target!).map((row) => row.id);
        if (column.nullable && (r.chance(0.25) || !targets.length)) return null;
        return targets.length ? r.pick(targets) : null;
      }
      case "user":
        return column.nullable && r.chance(0.2) ? null : r.pick(USERS);
      case "bool":
        return r.chance(0.5);
      case "enum":
        return r.pick(column.values!);
      case "text":
        return `${model}-${r.int(1000)}`;
    }
  }

  private newRow(model: ModelName, id: string, rows: (model: ModelName) => Row[]): Row | null {
    const row: Record<string, Value> = { id };
    for (const column of COLUMNS[model]) {
      const value = this.randomValue(model, column, rows);
      if (value === null && column.kind === "fk" && !column.nullable) return null;
      row[column.name] = value;
    }
    return row as Row;
  }

  /** One statement in transaction `xid`; returns false when it was blocked by another transaction's lock. */
  statement(xid: number): boolean {
    const r = this.random;
    const captured = !(this.faults && r.chance(0.15));
    const kind = r.next();
    let description = "";
    let bulk = false;
    const result = (() => {
      if (kind < 0.04 && !this.faults) {
        const model = r.pick<ModelName>(["comment", "share"]);
        description = `truncate ${model}`;
        return this.world.truncate(xid, model);
      }
      return this.world.statement(
        xid,
        (read, rows) => {
          if (kind < 0.45) {
            // Update one column of one row.
            const model = r.pick<ModelName>([...MUTABLE, "user"]);
            const candidates = rows(model);
            if (!candidates.length) return [];
            const row = r.pick(candidates);
            const column = r.pick(COLUMNS[model]);
            const value = this.randomValue(model, column, rows);
            description = `update ${model}:${row.id}.${column.name}=${value}`;
            if (value === null && column.kind === "fk" && !column.nullable) return [];
            return [{ model, id: row.id, row: { ...row, [column.name]: value } }];
          }
          if (kind < 0.62) {
            const model = r.pick(MUTABLE);
            const id = this.id(model);
            const row = this.newRow(model, id, rows);
            description = `insert ${model}:${id} ${JSON.stringify(row)}`;
            return row ? [{ model, id, row }] : [];
          }
          if (kind < 0.74) {
            const model = r.pick(MUTABLE);
            const candidates = rows(model);
            if (!candidates.length) return [];
            const row = r.pick(candidates);
            description = `delete ${model}:${row.id}`;
            return [{ model, id: row.id, row: null }];
          }
          if (kind < 0.8) {
            // INSERT … ON CONFLICT DO UPDATE: an existing id updates, a new one inserts.
            const model = r.pick(MUTABLE);
            const candidates = rows(model);
            const existing = candidates.length && r.chance(0.6) ? r.pick(candidates) : null;
            const id = existing?.id ?? this.id(model);
            const row = this.newRow(model, id, rows);
            description = `upsert ${model}:${id} ${JSON.stringify(row)}`;
            return row ? [{ model, id, row }] : [];
          }
          if (kind < 0.85) {
            // A primary-key change: the old id goes, the new one appears (a leaf model, so nothing references it).
            const candidates = rows("comment");
            if (!candidates.length) return [];
            const row = r.pick(candidates);
            const id = this.id("comment");
            description = `rekey comment:${row.id}→${id}`;
            return [{ model: "comment" as ModelName, id: row.id, row: null }, { model: "comment" as ModelName, id, row: { ...row, id } }];
          }
          // A bulk statement: every row of a model matching one column value gets a new value.
          bulk = true;
          const model = r.pick<ModelName>(["issue", "project", "membership", "comment"]);
          const candidates = rows(model);
          if (!candidates.length) return [];
          const column = r.pick(COLUMNS[model].filter((c) => c.kind !== "text"));
          const filter = r.pick(COLUMNS[model].filter((c) => c.kind === "fk"));
          const value = this.randomValue(model, column, rows);
          if (value === null && column.kind === "fk" && !column.nullable) return [];
          const match = r.pick(candidates)[filter.name];
          description = `bulk ${model} where ${filter.name}=${match} set ${column.name}=${value}`;
          return candidates.filter((row) => row[filter.name] === match).map((row) => ({ model, id: row.id, row: { ...row, [column.name]: value } }));
        },
        { captured, bulk },
      );
    })();
    this.log(`tx${xid} ${description}${captured ? "" : " (uncaptured)"} → ${result}`);
    return result !== "blocked";
  }

  /* ----------------------------------------------------------------------------------------------
   * Steps
   * -------------------------------------------------------------------------------------------- */

  step() {
    const r = this.random;
    const w = this.world;
    const roll = r.next();
    const active = w.activeTxns();
    if (roll < 0.12 && active.length < 3) {
      const xid = w.begin();
      this.txns++;
      this.txnStatements.set(xid, 1 + r.int(3));
      this.log(`begin tx${xid}`);
      return;
    }
    if (roll < 0.42 && active.length) {
      const xid = r.pick(active);
      const left = this.txnStatements.get(xid) ?? 0;
      if (left <= 0) {
        if (r.chance(0.08)) {
          w.rollback(xid);
          this.log(`rollback tx${xid}`);
        } else {
          w.commit(xid);
          this.log(`commit tx${xid}`);
        }
        this.txnStatements.delete(xid);
        return;
      }
      if (this.statement(xid)) this.txnStatements.set(xid, left - 1);
      else if (active.every((other) => other === xid || (this.txnStatements.get(other) ?? 0) > 0) && r.chance(0.3)) {
        // Blocked: give up this transaction (a lock timeout or deadlock victim).
        w.rollback(xid);
        this.txnStatements.delete(xid);
        this.log(`rollback tx${xid} (blocked)`);
      }
      return;
    }
    if (roll < 0.55) {
      const batch = 1 + r.int(5);
      w.drain(batch);
      this.log(`drain ${batch} → head ${w.head}`);
      return;
    }
    const client = r.pick(this.clients);
    const choice = r.next();
    if (!client.connected) {
      if (choice < 0.5) {
        client.bootstrap();
        this.log(`${client.name} connect (cursor ${client.cursor})`);
      }
      return;
    }
    if (choice < 0.35) {
      client.pull();
      this.log(`${client.name} pull → ${client.cursor}`);
    } else if (choice < 0.6) {
      if (client.processInbox()) this.log(`${client.name} inbox`);
    } else if (choice < 0.72 && client.mode === "lazy") {
      const [model, field, value] = this.randomKey();
      if (value) {
        client.loadKey(model, field, value);
        this.log(`${client.name} load ${model}|${field}|${value}`);
      }
    } else if (choice < 0.77 && client.mode === "lazy" && client.keys.size) {
      const key = r.pick([...client.keys]);
      client.evict(key);
      this.log(`${client.name} evict ${key}`);
    } else if (choice < 0.82) {
      client.disconnect();
      this.log(`${client.name} offline`);
    } else if (choice < 0.85) {
      const through = w.head - r.int(4);
      w.prune(through);
      this.log(`prune through ${w.prunedThrough}`);
    } else if (choice < 0.865) {
      w.changePlan(randomPlan(r, w.plan.version + 1));
      this.log(`plan change ${JSON.stringify(w.plan)}`);
    } else if (choice < 0.885) {
      // The staff claim comes from the session, resolved again on the next request (an allowlist changed); the
      // stream's session follows at once (a pull resolves it too) or later (a socket's is checked periodically).
      client.session = { ...client.session, staff: !client.session.staff };
      if (choice < 0.875) client.streamSession = client.session;
      this.log(`${client.name} claim staff ${client.session.staff ? "granted" : "removed"}${choice < 0.875 ? "" : " (stream session later)"}`);
    } else if (choice < 0.895 && client.streamSession !== client.session) {
      client.streamSession = client.session;
      this.log(`${client.name} stream session checked again`);
    }
  }

  private randomKey(): [ModelName, string, string | null] {
    const r = this.random;
    const w = this.world;
    const options: [ModelName, string, ModelName][] = [
      ["team", "id", "team"],
      ["issue", "id", "issue"],
      ["issue", "teamId", "team"],
      ["comment", "issueId", "issue"],
      ["project", "teamId", "team"],
      ["membership", "teamId", "team"],
      ["share", "projectId", "project"],
      ["issue", "parentId", "issue"],
    ];
    const [model, field, source] = r.pick(options);
    const ids = [...w.data[source].keys()];
    return [model, field, ids.length ? r.pick(ids) : null];
  }

  /* ----------------------------------------------------------------------------------------------
   * Quiescence and the oracle
   * -------------------------------------------------------------------------------------------- */

  quiesce() {
    const w = this.world;
    for (const xid of w.activeTxns()) {
      w.commit(xid);
      this.log(`commit tx${xid} (quiesce)`);
    }
    // Sockets check their sessions again eventually.
    for (const client of this.clients) client.streamSession = client.session;
    this.settleAll();
    if (this.faults) {
      // Missed captures are repaired by periodic revalidation only.
      for (const client of this.clients) client.requestFullRevalidation(false);
      this.log(`periodic revalidation`);
      this.settleAll();
    }
  }

  private settleAll() {
    const w = this.world;
    for (let round = 0; round < 400; round++) {
      while (w.committedQueue()) w.drain(1000);
      let busy = false;
      for (const client of this.clients) {
        if (!client.connected) client.bootstrap();
        for (let answers = 0; client.processInbox(); answers++) {
          busy = true;
          if (answers > 5000) throw new Violation(`${client.name}: answers keep arriving (a request loop)`);
        }
        if (client.pull()) busy = true;
        if (!client.idle()) busy = true;
      }
      if (!busy && !w.committedQueue() && this.clients.every((client) => client.cursor === w.head && client.idle())) return;
    }
    throw new Violation("no quiescence after 400 rounds (a request loop)");
  }

  check() {
    const w = this.world;
    for (const model of MODELS) for (const row of w.data[model].values()) for (const column of COLUMNS[model]) {
      if (column.kind === "fk" && row[column.name] != null && !w.data[column.target!].has(String(row[column.name]))) throw new Error(`simulator bug: ${model}:${row.id}.${column.name} → missing ${row[column.name]}`);
    }
    for (const client of this.clients) {
      const expectedTokens = viewerTokens(w.data, client.session.viewer);
      if (client.session.staff) expectedTokens.add("claim|staff");
      if ([...expectedTokens].sort().join() !== [...client.tokens].sort().join()) {
        throw new Violation(`I3: ${client.name} tokens ${[...client.tokens].sort()} ≠ ${[...expectedTokens].sort()}`);
      }
      const visibility = w.visibility(expectedTokens);
      for (const model of MODELS) {
        for (const [id, row] of client.data[model]) {
          if (!visibility.rows[model].has(id)) throw new Violation(`I1: ${client.name} (${client.session.viewer}/${client.mode}) keeps ${model}:${id}, which it can't read`);
          const truth = w.data[model].get(id)!;
          const expected = model === "issue" && !visibility.notes.has(id) ? { ...truth, note: null } : truth;
          for (const column of ["id", ...COLUMNS[model].map((c) => c.name)]) {
            if (row[column] !== expected[column]) throw new Violation(`I2: ${client.name} has ${model}:${id}.${column}=${row[column]}, server ${expected[column]}`);
          }
        }
        if (client.mode === "all") {
          for (const id of visibility.rows[model]) if (!client.data[model].has(id)) throw new Violation(`I2: ${client.name} (all) lacks ${model}:${id}`);
        }
      }
      if (client.mode === "lazy") {
        for (const key of client.keys) {
          const [model, field, value] = key.split("|") as [ModelName, string, string];
          for (const id of visibility.rows[model]) {
            const row = w.data[model].get(id)!;
            if (String(row[field]) === value && !client.data[model].has(id)) throw new Violation(`I2: ${client.name} (lazy) covers ${key} but lacks ${model}:${id}`);
          }
        }
      }
    }
  }
}

export function runHistory(options: HistoryOptions): HistoryResult {
  const sim = new Sim(options.seed, options.variant ?? "correct", options.trace ?? false);
  let messages = 0;
  try {
    const steps = options.steps ?? 20 + sim.random.int(60);
    for (let index = 0; index < steps; index++) sim.step();
    sim.quiesce();
    sim.check();
    return { ok: true, seed: options.seed, stats: { actions: sim.world.head, messages: sim.world.messagesSent, txns: sim.txns, faults: sim.faults } };
  } catch (error) {
    if (!(error instanceof Violation)) throw error;
    messages = sim.world.messagesSent;
    return { ok: false, seed: options.seed, error: error.message, ...(sim.trace ? { trace: sim.trace } : {}), stats: { actions: sim.world.head, messages, txns: sim.txns, faults: sim.faults } };
  }
}
