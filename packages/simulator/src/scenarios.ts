import { Client } from "./client";
import { COLUMNS, MODELS, viewerTokens, type Formula, type ModelName, type Plan, type Row } from "./model";
import type { Variant } from "./variants";
import { Violation, World, type Message } from "./world";

/**
 * Scripted histories: one per adversarial-review finding and per rule the simulator found (docs/sync-architecture.md,
 * "Adversarial review" and "Simulator findings"). Each is deterministic; `runScenario` returns the violation, if any.
 */

type Rules = Partial<Record<ModelName, Formula>>;

const own = (column: string) => [{ t: "own" as const, kind: "user" as const, column }];
const edge = (column: string, target: ModelName) => [{ t: "edge" as const, column, target }];
const ownId = (kind: "team" | "project" | "org") => [{ t: "ownId" as const, kind }];

function plan(rules: Rules, noteRule: Formula = [[{ t: "claim" }]]): Plan {
  const all = Object.fromEntries(MODELS.map((model) => [model, rules[model] ?? [[{ t: "claim" }]]])) as Record<ModelName, Formula>;
  return { version: 1, rules: all, noteRule };
}

class Script {
  readonly world: World;
  readonly clients: Client[] = [];
  /** Every message any client received, for existence-leak checks. */
  readonly delivered: { client: string; message: Message }[] = [];

  constructor(rules: Rules, rows: Partial<Record<ModelName, Row[]>>, readonly variant: Variant, noteRule?: Formula, bulkRows = 100) {
    this.world = new World(plan(rules, noteRule), variant, bulkRows);
    for (const model of MODELS) for (const row of rows[model] ?? []) this.world.seed(model, row);
    this.world.initTokens();
    const pull = this.world.pull.bind(this.world);
    this.world.pull = (session, cursor, known, interest, version) => {
      const result = pull(session, cursor, known, interest, version);
      if (result.t === "ok") for (const message of result.messages) this.delivered.push({ client: session.viewer, message });
      return result;
    };
  }

  client(viewer: string, mode: "all" | "lazy" = "all", staff = false): Client {
    const client = new Client(`c${this.clients.length}`, { viewer, staff }, mode, this.world, this.variant);
    this.clients.push(client);
    client.bootstrap();
    return client;
  }

  /** One committed transaction of single-row writes (null deletes). */
  tx(...writes: [ModelName, string, Partial<Row> | null][]) {
    const xid = this.world.begin();
    for (const [model, id, patch] of writes) {
      const result = this.world.statement(xid, (read) => {
        const current = read(model, id);
        return [{ model, id, row: patch === null ? null : ({ ...(current ?? { id }), ...patch } as Row) }];
      });
      if (result !== "ok") throw new Error(`scenario statement ${model}:${id} ${result}`);
    }
    this.world.commit(xid);
  }

  drain(batch = 1000) {
    while (this.world.committedQueue()) this.world.drain(batch);
  }

  /** Pull and answer until nothing changes. */
  settle() {
    for (let round = 0; round < 100; round++) {
      let busy = false;
      for (const client of this.clients) {
        while (client.processInbox()) busy = true;
        if (client.pull()) busy = true;
      }
      if (!busy && this.clients.every((client) => client.idle() && client.cursor === this.world.head)) return;
    }
    throw new Violation("no quiescence");
  }

  check() {
    const w = this.world;
    for (const client of this.clients) {
      const tokens = viewerTokens(w.data, client.session.viewer);
      if (client.session.staff) tokens.add("claim|staff");
      if ([...tokens].sort().join() !== [...client.tokens].sort().join()) throw new Violation(`I3: ${client.name} tokens ${[...client.tokens]} ≠ ${[...tokens]}`);
      const visibility = w.visibility(tokens);
      for (const model of MODELS) {
        for (const [id, row] of client.data[model]) {
          if (!visibility.rows[model].has(id)) throw new Violation(`I1: ${client.name} keeps ${model}:${id}`);
          const truth = w.data[model].get(id)!;
          const expected = model === "issue" && !visibility.notes.has(id) ? { ...truth, note: null } : truth;
          for (const column of ["id", ...COLUMNS[model].map((c) => c.name)]) if (row[column] !== expected[column]) throw new Violation(`I2: ${client.name} ${model}:${id}.${column}=${row[column]} ≠ ${expected[column]}`);
        }
        if (client.mode === "all") for (const id of visibility.rows[model]) if (!client.data[model].has(id)) throw new Violation(`I2: ${client.name} lacks ${model}:${id}`);
      }
      for (const key of client.keys) {
        const [model, field, value] = key.split("|") as [ModelName, string, string];
        for (const id of visibility.rows[model]) if (String(w.data[model].get(id)![field]) === value && !client.data[model].has(id)) throw new Violation(`I2: ${client.name} covers ${key} but lacks ${model}:${id}`);
      }
    }
  }
}

const base = {
  org: [{ id: "o1", name: "o1" }, { id: "o2", name: "o2" }],
  user: [{ id: "u1", orgId: "o1", name: "u1" }, { id: "u2", orgId: "o2", name: "u2" }, { id: "u3", orgId: "o2", name: "u3" }],
};
const team = (id: string, ownerId: string, orgId = "o1", plan = "free"): Row => ({ id, orgId, ownerId, plan, name: id });
const issue = (id: string, teamId: string, extra: Partial<Row> = {}): Row => ({ id, teamId, parentId: null, assigneeId: null, published: true, title: id, note: `${id} note`, ...extra });

export const SCENARIOS: Readonly<Record<string, (variant: Variant) => void>> = {
  /** Finding 1: a parent leaves and returns around a child's move to an unreadable parent. */
  parentLeavesAndReturns(variant) {
    const s = new Script({ team: [own("ownerId")], issue: [edge("teamId", "team")] }, { ...base, team: [team("t1", "u1"), team("t2", "u3")], issue: [issue("i1", "t1")] }, variant);
    s.client("u1");
    s.tx(["team", "t1", { ownerId: "u2" }]);
    s.tx(["issue", "i1", { teamId: "t2" }]);
    s.drain(); // the child's move is routed while its old parent is out of the client's reach
    s.tx(["team", "t1", { ownerId: "u1" }]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Finding 1, edge-only facts: the parent's own facts don't change, only where its edge points. */
  parentEdgeLeavesAndReturns(variant) {
    const s = new Script({ org: [ownId("org")], team: [edge("orgId", "org")], issue: [edge("teamId", "team")] }, { ...base, team: [team("t1", "u3", "o1"), team("t2", "u3", "o2")], issue: [issue("i1", "t1")] }, variant);
    s.client("u1");
    s.tx(["team", "t1", { orgId: "o2" }]);
    s.tx(["issue", "i1", { teamId: "t2" }]);
    s.drain();
    s.tx(["team", "t1", { orgId: "o1" }]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Finding 2: issues whose parents form a cycle don't keep each other alive. */
  dataCycle(variant) {
    const s = new Script(
      { team: [ownId("team")], membership: [own("userId")], issue: [edge("teamId", "team"), edge("parentId", "issue")] },
      { ...base, team: [team("t1", "u3"), team("t2", "u3")], membership: [{ id: "m1", teamId: "t1", userId: "u1" }], issue: [issue("i1", "t1"), issue("i2", "t1")] },
      variant,
    );
    s.client("u1");
    s.tx(["issue", "i1", { parentId: "i2" }], ["issue", "i2", { parentId: "i1" }]);
    s.tx(["issue", "i1", { teamId: "t2" }], ["issue", "i2", { teamId: "t2" }]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Finding 3: a lazy client gaining a token receives newly visible rows of covered keys and newly readable fields. */
  lazyTokenGain(variant) {
    const s = new Script(
      { team: [ownId("team")], membership: [own("userId")], issue: [own("assigneeId"), edge("teamId", "team")] },
      { ...base, team: [team("t1", "u3", "o1", "pro")], issue: [issue("i1", "t1", { assigneeId: "u1" }), issue("i2", "t1")] },
      variant,
      [[{ t: "edge", column: "teamId", target: "team" }]],
    );
    const lazy = s.client("u1", "lazy");
    lazy.loadKey("issue", "teamId", "t1");
    s.settle();
    s.tx(["membership", "m9", { teamId: "t1", userId: "u1" }]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Finding 4: edits of a draft under a readable parent reach no reader (no delete for a row it never held). */
  draftUnderReadableParent(variant) {
    const s = new Script(
      { team: [own("ownerId")], issue: [edge("teamId", "team")], comment: [[{ t: "local", column: "published", value: true }, ...edge("issueId", "issue")], own("authorId")] },
      { ...base, team: [team("t1", "u1")], issue: [issue("i1", "t1")], comment: [{ id: "c1", issueId: "i1", authorId: "u2", published: false, body: "draft" }] },
      variant,
    );
    s.client("u1");
    s.tx(["comment", "c1", { body: "draft 2" }]);
    s.tx(["comment", "c1", null]);
    s.drain();
    s.settle();
    if (s.delivered.some(({ message }) => "id" in message && message.id === "c1")) throw new Violation("I4: a reader heard about a draft it never saw");
    s.check();
  },
  /** Finding 4: insert then reassign in one transaction tells the first owner nothing. */
  insertThenReassign(variant) {
    const s = new Script({ comment: [own("authorId")], issue: [[{ t: "claim" }]] }, { ...base, team: [team("t1", "u1")], issue: [issue("i1", "t1")] }, variant);
    s.client("u1");
    const xid = s.world.begin();
    s.world.statement(xid, () => [{ model: "comment", id: "c9", row: { id: "c9", issueId: "i1", authorId: "u1", published: true, body: "x" } }]);
    s.world.statement(xid, (read) => [{ model: "comment", id: "c9", row: { ...read("comment", "c9")!, authorId: "u2" } }]);
    s.world.commit(xid);
    s.drain();
    s.settle();
    if (s.delivered.some(({ client, message }) => client === "u1" && "id" in message && message.id === "c9")) throw new Violation("I4: the first owner heard about a row it never could read");
    s.check();
  },
  /** Finding 5: a primary-key change is a delete of the old id and an insert of the new one. */
  primaryKeyChange(variant) {
    const s = new Script({ comment: [own("authorId")] }, { ...base, team: [team("t1", "u1")], issue: [issue("i1", "t1")], comment: [{ id: "c1", issueId: "i1", authorId: "u1", published: true, body: "x" }] }, variant);
    s.client("u1");
    const xid = s.world.begin();
    s.world.statement(xid, (read) => [{ model: "comment", id: "c1", row: null }, { model: "comment", id: "c2", row: { ...read("comment", "c1")!, id: "c2" } }]);
    s.world.commit(xid);
    s.drain();
    s.settle();
    s.check();
  },
  /** Finding 5: A → B → C across transactions; a client that loaded the row in state B still learns it left. */
  tokenChainAcrossLoad(variant) {
    const s = new Script({ comment: [own("authorId")] }, { ...base, team: [team("t1", "u1")], issue: [issue("i1", "t1")], comment: [{ id: "c1", issueId: "i1", authorId: "u1", published: true, body: "x" }] }, variant);
    s.tx(["comment", "c1", { authorId: "u2" }]);
    const b = s.client("u2");
    s.tx(["comment", "c1", { authorId: "u3" }]);
    s.drain(1000);
    void b;
    s.settle();
    s.check();
  },
  /** Finding 6: a load read before a delete doesn't resurrect the row. */
  loadRacesDelete(variant) {
    const s = new Script({ comment: [own("authorId")] }, { ...base, team: [team("t1", "u1")], issue: [issue("i1", "t1")], comment: [{ id: "c1", issueId: "i1", authorId: "u1", published: true, body: "x" }] }, variant);
    const lazy = s.client("u1", "lazy");
    lazy.loadKey("comment", "issueId", "i1");
    s.tx(["comment", "c1", null]);
    s.drain();
    lazy.pull();
    s.settle();
    s.check();
  },
  /** Finding 7: two membership changes of one viewer in separate transactions and batches. */
  concurrentRecomputes(variant) {
    const s = new Script({ team: [ownId("team")], membership: [own("userId")] }, { ...base, team: [team("t1", "u3")], membership: [{ id: "m1", teamId: "t1", userId: "u1" }] }, variant);
    s.client("u1");
    s.tx(["membership", "m1", null]);
    s.tx(["membership", "m2", { teamId: "t1", userId: "u1" }]);
    s.world.drain(1);
    s.clients[0]!.pull();
    s.drain();
    s.settle();
    s.check();
  },
  /** Finding 8: a bulk update of a parent table invalidates the scopes below it. */
  bulkMarkerOnParent(variant) {
    const s = new Script(
      { team: [ownId("team")], membership: [own("userId")], issue: [[...edge("teamId", "team"), { t: "parentCondition", column: "teamId", target: "team", field: "plan", value: "pro" }]] },
      { ...base, team: [team("t1", "u3", "o1", "free"), team("t2", "u3", "o1", "free")], membership: [{ id: "m1", teamId: "t1", userId: "u1" }, { id: "m2", teamId: "t2", userId: "u1" }], issue: [issue("i1", "t1"), issue("i2", "t2")] },
      variant,
      undefined,
      1,
    );
    s.client("u1");
    const xid = s.world.begin();
    s.world.statement(xid, (_read, rows) => rows("team").map((row) => ({ model: "team" as ModelName, id: row.id, row: { ...row, plan: "pro" } })), { bulk: true });
    s.world.commit(xid);
    s.drain();
    s.settle();
    s.check();
  },
  /** Simulator finding: a parent's `parentCondition` column changing grants its children. */
  parentConditionGain(variant) {
    const s = new Script(
      { team: [own("ownerId")], issue: [[...edge("teamId", "team"), { t: "parentCondition", column: "teamId", target: "team", field: "plan", value: "pro" }]] },
      { ...base, team: [team("t1", "u1", "o1", "free")], issue: [issue("i1", "t1")] },
      variant,
    );
    s.client("u1");
    s.tx(["team", "t1", { plan: "pro" }]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Simulator finding: a lazy collection key follows its parent (the parent becoming readable grants its rows). */
  lazyKeyParent(variant) {
    const s = new Script({ project: [own("ownerId")], share: [edge("projectId", "project")] }, { ...base, team: [team("t1", "u3")], project: [{ id: "p1", teamId: "t1", ownerId: "u3", published: false, name: "p1" }], share: [{ id: "s1", projectId: "p1", userId: "u3" }] }, variant);
    const lazy = s.client("u1", "lazy");
    lazy.loadKey("share", "projectId", "p1");
    s.settle();
    s.tx(["project", "p1", { ownerId: "u1" }]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Simulator finding: a server delete of a parent cascades its children even when the child's own delete was routed elsewhere. */
  deletedParentCascades(variant) {
    const s = new Script({ team: [ownId("team")], membership: [own("userId")], issue: [edge("teamId", "team")], comment: [edge("issueId", "issue")] }, { ...base, team: [team("t1", "u3"), team("t2", "u3")], membership: [{ id: "m1", teamId: "t1", userId: "u1" }], issue: [issue("i1", "t1")], comment: [{ id: "c1", issueId: "i1", authorId: "u3", published: true, body: "x" }] }, variant);
    s.client("u1");
    s.tx(["issue", "i1", { teamId: "t2" }]);
    s.tx(["comment", "c1", null]);
    s.drain();
    s.tx(["issue", "i1", { teamId: "t1" }]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Simulator finding: a token lost and regained in one batch still removes what depended on it. */
  tokenLostAndRegained(variant) {
    const s = new Script({ team: [ownId("team")], membership: [own("userId")], issue: [edge("teamId", "team")] }, { ...base, team: [team("t1", "u3")], membership: [{ id: "m1", teamId: "t1", userId: "u1" }], issue: [issue("i1", "t1"), issue("i2", "t1")] }, variant);
    s.client("u1");
    s.tx(["membership", "m1", null]);
    s.tx(["issue", "i1", null]);
    s.drain();
    s.tx(["membership", "m2", { teamId: "t1", userId: "u1" }]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Simulator finding: a row inserted in one transaction, read by a client, then deleted in another, merged in one drain. */
  insertedThenDeletedAcrossTransactions(variant) {
    const s = new Script({ comment: [own("authorId")] }, { ...base, team: [team("t1", "u1")], issue: [issue("i1", "t1")] }, variant);
    s.tx(["comment", "c9", { issueId: "i1", authorId: "u1", published: true, body: "x" }]);
    s.client("u1"); // bootstraps with c9 before the insert is drained
    s.tx(["comment", "c9", { body: "y" }], ["comment", "c9", null]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Simulator finding: a lazy client's interest grows within a pull (a row first delivered, then changed). */
  lazyInterestGrowsWithinPull(variant) {
    const s = new Script({ comment: [own("authorId")] }, { ...base, team: [team("t1", "u1")], issue: [issue("i1", "t1"), issue("i2", "t1")] }, variant);
    const lazy = s.client("u1", "lazy");
    lazy.loadKey("comment", "issueId", "i1");
    s.settle();
    s.tx(["comment", "c9", { issueId: "i1", authorId: "u1", published: true, body: "x" }]);
    s.tx(["comment", "c9", { issueId: "i2" }]);
    s.drain();
    s.tx(["comment", "c9", { body: "y" }]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Simulator finding: a key revalidation tells a row that moved to another covered key from one that is gone. */
  keyRevalidationAfterMove(variant) {
    const s = new Script({ team: [[{ t: "claim" }]], membership: [edge("teamId", "team")] }, { ...base, team: [team("t1", "u3"), team("t3", "u3")], membership: [{ id: "m0", teamId: "t3", userId: "u2" }] }, variant);
    const lazy = s.client("u1", "lazy", true);
    lazy.loadKey("membership", "teamId", "t3");
    lazy.loadKey("membership", "teamId", "t1");
    s.settle();
    s.tx(["membership", "m0", { teamId: "t1" }]);
    s.tx(["team", "t3", { plan: "pro" }]); // any access-irrelevant change of the old parent
    s.drain();
    // The old key is revalidated before the stream brings the move.
    (lazy as unknown as { sendRevalidation(scope: unknown, full: boolean): void }).sendRevalidation({ models: [], keys: ["membership|teamId|t3"], ids: new Map() }, false);
    while (lazy.processInbox());
    s.settle();
    s.check();
  },
  /** Simulator finding: an answer read before the viewer's tokens last changed is asked again, not applied. */
  answerBeforeTokenLoss(variant) {
    const s = new Script(
      { team: [ownId("team")], membership: [edge("teamId", "team")] },
      { ...base, team: [team("t1", "u3"), team("t3", "u3")], membership: [{ id: "m1", teamId: "t3", userId: "u1" }, { id: "m2", teamId: "t3", userId: "u2" }] },
      variant,
    );
    const client = s.client("u1");
    // A load is read now; before it lands the viewer loses the team, m2 moves away, and the viewer rejoins.
    (client as unknown as { request(request: unknown): void }).request({ t: "token", token: "team|t3" });
    s.tx(["membership", "m1", null]);
    s.tx(["membership", "m2", { teamId: "t1" }]);
    s.drain();
    client.pull();
    s.tx(["membership", "m9", { teamId: "t3", userId: "u1" }]);
    s.drain();
    s.settle();
    s.check();
  },
  /** Simulator finding: a lazy answer older than the stream position is caught up for its addresses. */
  lazyAnswerReplay(variant) {
    const s = new Script({ team: [own("ownerId")] }, { ...base, team: [team("t1", "u1")] }, variant);
    const lazy = s.client("u1", "lazy");
    lazy.loadKey("team", "id", "t1");
    s.tx(["team", "t1", { ownerId: "u2" }]);
    s.drain();
    lazy.pull();
    s.settle();
    s.check();
  },
};

export function runScenario(name: string, variant: Variant = "correct"): string | null {
  try {
    SCENARIOS[name]!(variant);
    return null;
  } catch (error) {
    if (error instanceof Violation) return error.message;
    throw error;
  }
}
