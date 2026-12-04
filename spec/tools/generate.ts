/**
 * Regenerates `spec/schemas/*.json` and `spec/vectors/*.json` from the reference implementation
 * (`@clientdb/core`). Run with `yarn spec:generate`; CI checks the committed files are up to date.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { agencySchema, issuesSchema } from "@clientdb/fixtures";
import { createSchema, exportSchema, model, schemaIdOf, t, type AnySchema } from "@clientdb/schema";
import {
  accessPlan,
  canonicalRow,
  createReplica,
  Digest,
  interestHash,
  runStep,
  toRowArray,
  type AccessPlan,
  type LoadKey,
  type Observation,
  type Operation,
  type RevalidateAnswer,
  type Step,
  type StepInput,
  type SyncAction,
  type Vector,
  type WireRow,
  type WireTransaction,
} from "@clientdb/core";

const root = fileURLToPath(new URL("..", import.meta.url));
const licenseSchema = createSchema({ license: model({ teamId: t.string(), plan: t.string(), key: t.string().restricted() }, { load: "eager" }) });
/** A card cascades from its board and from its (optional) assignee: deletes and archive state come from either. */
const cascadesSchema = createSchema({
  board: model({ name: t.string() }, { load: "eager", archivable: true }),
  person: model({ name: t.string() }, { load: "eager", archivable: true }),
  card: model({
    board: t.belongsTo("board", { inverse: "cards", onDelete: "cascade" }),
    assignee: t.belongsTo("person", { inverse: "cards", onDelete: "cascade" }).nullable(),
    title: t.string(),
  }),
});
const schemas: Record<string, AnySchema> = { "issues.json": issuesSchema, "agency.json": agencySchema, "license.json": licenseSchema, "cascades.json": cascadesSchema };

mkdirSync(`${root}/schemas`, { recursive: true });
for (const [file, s] of Object.entries(schemas)) writeFileSync(`${root}/schemas/${file}`, `${JSON.stringify(exportSchema(s), null, 2)}\n`);

/* ------------------------------------------------------------------------------------------------
 * Access plans
 * ---------------------------------------------------------------------------------------------- */

/** Team members read their team's visible issues, team admins every issue of the team; comments follow their issue. */
const issuesPlan = accessPlan({
  user: { read: [{ atoms: [{ type: "authenticated" }] }], fields: {} },
  team: { read: [{ atoms: [{ type: "id", kind: "team.member" }] }], fields: {} },
  issue: {
    read: [
      { atoms: [{ type: "fkToken", kind: "team.member", column: "teamId" }, { type: "local", condition: { type: "eq", field: "hidden", value: false } }] },
      { atoms: [{ type: "fkToken", kind: "team.admin", column: "teamId" }] },
    ],
    fields: {},
  },
  comment: { read: [{ atoms: [{ type: "edge", relation: "issue", column: "issueId", model: "issue" }] }], fields: {} },
});
/** The same, except hidden issues are readable by team members too. */
const openPlan = accessPlan({ ...issuesPlan.models, issue: { read: [{ atoms: [{ type: "fkToken", kind: "team.member", column: "teamId" }] }], fields: {} } });
/** Members read the issues of the team the session's `currentTeam` claim names (`issue.teamId.is($.claim(currentTeamClaim))`). */
const currentTeamPlan = accessPlan({
  ...issuesPlan.models,
  issue: { read: [{ atoms: [{ type: "fkToken", kind: "team.member", column: "teamId" }, { type: "token", kind: "claim:currentTeam", column: "teamId" }] }], fields: {} },
});
const licensePlan = accessPlan({
  license: { read: [{ atoms: [{ type: "fkToken", kind: "team.member", column: "teamId" }] }], fields: { key: [{ atoms: [{ type: "id", kind: "license.owner" }] }] } },
});

const viewer = ["authenticated|*", "public|*", "user|u1"];
const access = (tokens: readonly string[], plan: AccessPlan = issuesPlan): StepInput => ({ do: "access", tokens: [...viewer, ...tokens], planHash: plan.hash, plan });

/* ------------------------------------------------------------------------------------------------
 * Fixtures for the issues schema
 * ---------------------------------------------------------------------------------------------- */

const meta = issuesSchema.meta;
const row = (model: keyof typeof meta, data: Record<string, unknown>, stamp = 1): WireRow => [...toRowArray(meta[model]!, data), stamp];
const user = (id: string, name: string) => ({ id, name });
const team = (id: string, name: string) => ({ id, name });
const issue = (id: string, extra: Record<string, unknown> = {}) => ({ id, teamId: "t1", title: `Issue ${id}`, hidden: false, assigneeId: null, updatedAt: 1000, archivedAt: null, archivedBy: null, ...extra });
const comment = (id: string, issueId: string, body = `c ${id}`) => ({ id, issueId, body });
const cascadesRow = (model: keyof typeof cascadesSchema.meta, data: Record<string, unknown>): WireRow => [...toRowArray(cascadesSchema.meta[model]!, data), 1];
const cascadesSeed: StepInput[] = [
  { do: "ingest", model: "board", rows: ["b1", "b2"].map((id) => cascadesRow("board", { id, name: id, archivedAt: null, archivedBy: null })) },
  { do: "ingest", model: "person", rows: ["p1", "p2"].map((id) => cascadesRow("person", { id, name: id, archivedAt: null, archivedBy: null })) },
  {
    do: "ingest",
    model: "card",
    rows: [
      cascadesRow("card", { id: "k1", boardId: "b1", assigneeId: "p1", title: "both" }),
      cascadesRow("card", { id: "k2", boardId: "b2", assigneeId: "p1", title: "other board" }),
      cascadesRow("card", { id: "k3", boardId: "b1", assigneeId: null, title: "unassigned" }),
    ],
  },
];
const agencyRow = (model: keyof typeof agencySchema.meta, data: Record<string, unknown>): WireRow => [...toRowArray(agencySchema.meta[model]!, data), 1];
const full = (model: keyof typeof meta, data: Record<string, unknown>, stamp: number): SyncAction => ({ type: "upsert", model, id: data.id as string, stamp, row: toRowArray(meta[model]!, data) });
const removed = (model: string, id: string, stamp: number): SyncAction => ({ type: "delete", model, id, stamp });
const tokens = (add: string[], remove: string[] = []): SyncAction => ({ type: "tokens", add, remove });

const seed: StepInput[] = [
  { do: "ingest", model: "user", rows: [row("user", user("u1", "Alice")), row("user", user("u2", "Bob"))] },
  { do: "ingest", model: "team", rows: [row("team", team("t1", "A")), row("team", team("t2", "B"))] },
  { do: "ingest", model: "issue", rows: [row("issue", issue("i1", { assigneeId: "u1" })), row("issue", issue("i2")), row("issue", issue("i3", { teamId: "t2" }))] },
];
const withComments: StepInput[] = [
  ...seed,
  { do: "ingest", model: "comment", rows: [row("comment", comment("c1", "i1")), row("comment", comment("c2", "i1")), row("comment", comment("c3", "i2"))] },
  { do: "markCovered", model: "comment", field: "issueId", key: "i1" },
  { do: "markCovered", model: "comment", field: "issueId", key: "i2" },
];
/** The seed, read by a member of both teams under `issuesPlan`, with the stream at 1. */
const member: StepInput[] = [access(["team.member|t1", "team.member|t2"]), ...withComments, { do: "receive", packet: { syncId: "1", actions: [] } }];
const update = (model: string, id: string, data: Record<string, unknown>): Operation => ({ type: "update", model, id, data });
const del = (model: string, id: string): Operation => ({ type: "delete", model, id });
const create = (model: keyof typeof meta, data: Record<string, unknown>): Operation => ({ type: "create", model, id: data.id as string, data });

/** A load's answer; without `viewerTokens` it names the replica's tokens at that step, as a server's answer would. */
const loaded = (actions: SyncAction[], covered: LoadKey[], stamp: number, plan: AccessPlan | null = null, viewerTokens: string[] | null = null) => ({
  actions,
  covered,
  stamp,
  tokens: viewerTokens as string[],
  planHash: plan?.hash ?? "",
});
const memberTokens = [...viewer, "team.member|t1", "team.member|t2"];
const answered = (stamp: number, items: RevalidateAnswer[], viewerTokens: string[] = memberTokens, plan: AccessPlan = issuesPlan) => ({
  stamp,
  syncId: String(stamp),
  tokens: viewerTokens,
  planHash: plan.hash,
  items,
});
/** The last request the replica asked for in the steps so far. */
const latestRequest = (previous: readonly Observation[]) => previous.findLast((observation) => observation.requests.length)!.requests.at(-1)!;
const lastRequest = (previous: readonly Observation[]) => latestRequest(previous).id;

const license = (data: Record<string, unknown>, stamp: number, hidden?: string[]): SyncAction => ({
  type: "upsert",
  model: "license",
  id: data.id as string,
  stamp,
  row: toRowArray(licenseSchema.meta.license, data),
  ...(hidden ? { hidden } : {}),
});

/** A step, or a step built from the observations so far (to answer the requests the replica asked for). */
type ScenarioStep = StepInput | ((previous: readonly Observation[]) => StepInput);

const scenarios: { name: string; description: string; schema?: string; load?: "lazy" | "all"; steps: ScenarioStep[] }[] = [
  { name: "ingest", description: "Bulk ingest creates visible rows with their stamps.", steps: seed },
  {
    name: "create-confirm",
    description: "A local create is visible and in the outbox until confirmed; the server row becomes the base.",
    steps: [
      ...seed,
      { do: "commit", transactionId: "tx1", operations: [create("issue", issue("i9", { title: "New" }))] },
      { do: "receive", packet: { syncId: "5", actions: [full("issue", issue("i9", { title: "New" }), 5)], confirmed: ["tx1"] } },
    ],
  },
  {
    name: "rebase",
    description: "Pending writes stay on top of newer server state (per field) until confirmed.",
    steps: [
      ...seed,
      { do: "commit", transactionId: "tx1", operations: [update("issue", "i1", { title: "Local" })] },
      { do: "receive", packet: { syncId: "2", actions: [full("issue", issue("i1", { assigneeId: "u1", hidden: true }), 2)] } },
      { do: "commit", transactionId: "tx2", operations: [update("issue", "i1", { title: "Local 2" })] },
      { do: "receive", packet: { syncId: "3", actions: [full("issue", issue("i1", { assigneeId: "u1", hidden: true, title: "Local" }), 3)], confirmed: ["tx1"] } },
      { do: "receive", packet: { syncId: "4", actions: [full("issue", issue("i1", { assigneeId: "u1", hidden: true, title: "Local 2" }), 4)], confirmed: ["tx2"] } },
    ],
  },
  {
    name: "reject",
    description: "A rejected transaction is rolled back and leaves the undo history.",
    steps: [
      ...seed,
      { do: "commit", transactionId: "tx1", operations: [update("issue", "i1", { title: "Forbidden" })] },
      { do: "receive", packet: { syncId: null, actions: [], rejected: [{ clientTransactionId: "tx1", code: "Forbidden", message: "no" }] } },
    ],
  },
  {
    name: "stale-stamps",
    description: "A server copy applies only when its stamp is newer than the held one; at the same stamp only an answer wins.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "10", actions: [full("issue", issue("i2", { title: "v10" }), 10)] } },
      { do: "receive", packet: { syncId: "11", actions: [full("issue", issue("i2", { title: "v5" }), 5)] } },
      { do: "receive", packet: { syncId: "12", actions: [full("issue", issue("i2", { title: "v10 again" }), 10)] } },
      { do: "finishLoad", result: loaded([full("issue", issue("i2", { title: "v10 read" }), 10)], [], 10) },
    ],
  },
  {
    name: "pulled-token-change",
    description:
      "A token change in a pull's actions has no position until the pull's end: answers are asked again until then, and answers read before that position after it.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: null, actions: [{ type: "tokens", add: ["team.member|t2"], remove: [] }] } },
      { do: "finishLoad", result: loaded([full("issue", issue("i2", { title: "read at 1" }), 1)], [], 1) },
      { do: "receive", packet: { syncId: "3", actions: [] } },
      { do: "finishLoad", result: loaded([full("issue", issue("i2", { title: "read at 2" }), 2)], [], 2) },
      { do: "finishLoad", result: loaded([full("issue", issue("i2", { title: "read at 3" }), 3)], [], 3) },
    ],
  },
  {
    name: "pulled-token-change-same-position",
    description:
      "A pull that ends at the position it started from (nothing logged meanwhile) still positions its token change: answers read at that position apply.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "2", actions: [] } },
      { do: "receive", packet: { syncId: null, actions: [{ type: "tokens", add: ["team.member|t2"], remove: [] }] } },
      { do: "receive", packet: { syncId: "2", actions: [] } },
      { do: "finishLoad", result: loaded([full("issue", issue("i2", { title: "read at 2" }), 2)], [], 2) },
    ],
  },
  {
    name: "tombstones",
    description: "A server delete leaves a tombstone: older copies can't resurrect the row, newer ones can.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "10", actions: [removed("issue", "i1", 10)] } },
      { do: "receive", packet: { syncId: "11", actions: [full("issue", issue("i1"), 5)] } },
      { do: "finishLoad", result: loaded([full("issue", issue("i1", { title: "read before" }), 9)], [], 9) },
      { do: "receive", packet: { syncId: "12", actions: [full("issue", issue("i1", { title: "back" }), 12)] } },
    ],
  },
  {
    name: "server-delete-cascade",
    description: "A server delete of a parent removes the rows readable only through it (evaluation) and tombstones them at the delete's stamp.",
    steps: [
      ...member,
      { do: "receive", packet: { syncId: "9", actions: [removed("issue", "i1", 9)] } },
      { do: "receive", packet: { syncId: "10", actions: [full("comment", comment("c1", "i1"), 8)] } },
    ],
  },
  {
    name: "delete-cascade",
    description: "Local deletes cascade along onDelete: cascade, null setNull references, and refuse restricted ones.",
    steps: [
      ...withComments,
      { do: "commit", transactionId: "tx1", operations: [del("user", "u1")] },
      { do: "commit", transactionId: "tx2", operations: [del("issue", "i1")] },
      { do: "commit", transactionId: "tx3", operations: [del("team", "t1")] },
      { do: "undo", transactionId: "tx4" },
      { do: "undo", transactionId: "tx5" },
      { do: "redo", transactionId: "tx6" },
    ],
  },
  {
    name: "delete-unloaded",
    description: "Deleting a row whose lazy cascading children are not on the device is not undoable.",
    steps: [...seed, { do: "commit", transactionId: "tx1", operations: [del("issue", "i2")] }, { do: "markCovered", model: "comment", field: "issueId", key: "i1" }, { do: "commit", transactionId: "tx2", operations: [del("issue", "i1")] }],
  },
  {
    name: "two-cascading-parents-archive",
    description: "A row with two cascading parents is archived while either is; unarchiving one parent keeps it archived through the other.",
    schema: "cascades.json",
    steps: [
      ...cascadesSeed,
      { do: "commit", transactionId: "tx1", operations: [{ type: "archive", model: "board", id: "b1", archivedAt: 1000, archivedBy: null }] },
      { do: "commit", transactionId: "tx2", operations: [{ type: "archive", model: "person", id: "p1", archivedAt: 2000, archivedBy: null }] },
      { do: "commit", transactionId: "tx3", operations: [{ type: "unarchive", model: "board", id: "b1" }] },
      { do: "commit", transactionId: "tx4", operations: [{ type: "unarchive", model: "person", id: "p1" }] },
    ],
  },
  {
    name: "two-cascading-parents-delete",
    description: "Deleting either cascading parent deletes the row; undo restores it when the parent's rows were loaded by that key, and isn't possible when they weren't.",
    schema: "cascades.json",
    steps: [
      ...cascadesSeed,
      { do: "markCovered", model: "card", field: "assigneeId", key: "p1" },
      { do: "commit", transactionId: "tx1", operations: [del("person", "p1")] },
      { do: "undo", transactionId: "tx2" },
      { do: "markCovered", model: "card", field: "boardId", key: "b1" },
      { do: "commit", transactionId: "tx3", operations: [del("board", "b1")] },
      { do: "undo", transactionId: "tx4" },
      { do: "commit", transactionId: "tx5", operations: [del("board", "b2")] },
    ],
  },
  {
    name: "delete-unloaded-load-keys",
    description: "Every foreign key of a lazy model is a load key with its own coverage: a task's comments loaded by author are not loaded by task.",
    schema: "agency.json",
    steps: [
      { do: "ingest", model: "member", rows: [agencyRow("member", { id: "m1", name: "Ann", role: "staff", status: "active", orgId: null })] },
      { do: "ingest", model: "team", rows: [agencyRow("team", { id: "t1", name: "Studio", visibility: "open" })] },
      { do: "ingest", model: "project", rows: [agencyRow("project", { id: "p1", teamId: "t1", name: "Site", publicLink: false, archivedAt: null, archivedBy: null })] },
      { do: "ingest", model: "task", rows: ["k1", "k2"].map((id) => agencyRow("task", { id, projectId: "p1", title: `Task ${id}`, sensitivity: "normal", clientVisible: false, assigneeId: null, updatedAt: 1000, archivedAt: null, archivedBy: null })) },
      { do: "ingest", model: "comment", rows: [agencyRow("comment", { id: "c1", taskId: "k1", authorId: "m1", body: "hi", internal: false })] },
      { do: "markCovered", model: "comment", field: "authorId", key: "m1" },
      { do: "commit", transactionId: "tx1", operations: [del("task", "k1")] },
      { do: "markCovered", model: "comment", field: "taskId", key: "k2" },
      { do: "commit", transactionId: "tx2", operations: [del("task", "k2")] },
    ],
  },
  {
    name: "undo-skips-foreign-changes",
    description: "Undo restores only fields nobody else changed since; redo re-applies.",
    steps: [
      ...seed,
      { do: "commit", transactionId: "tx1", operations: [update("issue", "i1", { title: "Mine", hidden: true })] },
      { do: "receive", packet: { syncId: "2", actions: [full("issue", issue("i1", { assigneeId: "u1", title: "Mine", hidden: true }), 2)], confirmed: ["tx1"] } },
      { do: "receive", packet: { syncId: "3", actions: [full("issue", issue("i1", { assigneeId: "u1", title: "Mine", hidden: false }), 3)] } },
      { do: "undo", transactionId: "tx2" },
      { do: "redo", transactionId: "tx3" },
    ],
  },
  {
    name: "undo-create-and-groups",
    description: "Undo of a create deletes it; an undo group undoes several transactions at once; new writes clear redo.",
    steps: [
      ...seed,
      { do: "commit", transactionId: "tx1", operations: [create("issue", issue("n1"))] },
      { do: "undo", transactionId: "tx2" },
      { do: "undoGroup", steps: [{ do: "commit", transactionId: "tx3", operations: [create("issue", issue("n2"))] }, { do: "commit", transactionId: "tx4", operations: [create("issue", issue("n3"))] }] },
      { do: "undo", transactionId: "tx5" },
      { do: "commit", transactionId: "tx6", operations: [update("issue", "i2", { title: "x" })] },
    ],
  },
  {
    name: "archive",
    description: "Archiving sets the archived flag on the row and its cascading descendants; undo unarchives.",
    steps: [
      ...withComments,
      { do: "commit", transactionId: "tx1", operations: [{ type: "archive", model: "issue", id: "i1", archivedAt: 5000, archivedBy: "u1" }] },
      { do: "undo", transactionId: "tx2" },
      { do: "redo", transactionId: "tx3" },
      { do: "commit", transactionId: "tx4", operations: [{ type: "unarchive", model: "issue", id: "i1" }] },
      { do: "commit", transactionId: "tx5", operations: [{ type: "archive", model: "team", id: "t1", archivedAt: 1, archivedBy: null }] },
    ],
  },
  {
    name: "archived-parent-arrives-late",
    description: "Children ingested before their archived parent become archived when it arrives.",
    steps: [
      { do: "ingest", model: "comment", rows: [row("comment", comment("c1", "i1"))] },
      { do: "ingest", model: "issue", rows: [row("issue", issue("i1", { archivedAt: 1, archivedBy: "u1" }))] },
      { do: "receive", packet: { syncId: "2", actions: [full("issue", issue("i1"), 2)] } },
    ],
  },
  {
    name: "drafts",
    description: "Drafts overlay visible state; saving sends only changed fields; reverting restores; deleted rows refuse drafts.",
    steps: [
      ...seed,
      { do: "draft", model: "issue", id: "i1", data: { title: "Draft", hidden: false } },
      { do: "revertDraft", model: "issue", id: "i1" },
      { do: "draft", model: "issue", id: "i1", data: { title: "Saved", hidden: false } },
      { do: "save", transactionId: "tx1", rows: [["issue", "i1"]] },
      { do: "commit", transactionId: "tx2", operations: [del("issue", "i2")] },
      { do: "draft", model: "issue", id: "i2", data: { title: "x" } },
    ],
  },
  {
    name: "previews",
    description:
      "A preview transaction changes visible rows on top of server state, keeps the row's own draft out, is never in the outbox or undoable, and discardPreview removes it.",
    steps: [
      ...seed,
      { do: "draft", model: "issue", id: "i1", data: { title: "Draft" } },
      { do: "commit", transactionId: "p1", mode: "preview", operations: [update("issue", "i1", { hidden: true }), create("issue", issue("n1", { title: "Preview" })), del("issue", "i2")] },
      { do: "receive", packet: { syncId: "2", actions: [full("issue", issue("i1", { assigneeId: "u2" }), 2)] } },
      { do: "commit", transactionId: "tx1", operations: [update("issue", "i3", { title: "Mine" })] },
      { do: "receive", packet: { syncId: "3", actions: [], confirmed: ["p1"] } },
      { do: "discardPreview", transactionId: "p1" },
    ],
  },
  {
    name: "validation-errors",
    description: "Unknown fields, key changes, duplicates and missing rows are refused locally.",
    steps: [
      ...seed,
      { do: "commit", transactionId: "tx1", operations: [update("issue", "i1", { nope: 1 })] },
      { do: "commit", transactionId: "tx2", operations: [update("issue", "i1", { id: "x" })] },
      { do: "commit", transactionId: "tx3", operations: [create("issue", issue("i1"))] },
      { do: "commit", transactionId: "tx4", operations: [update("issue", "missing", { title: "x" })] },
      { do: "commit", transactionId: "tx5", operations: [{ type: "create", model: "issue", id: "i8", data: { teamId: "t1" } }] },
      { do: "commit", transactionId: "tx6", operations: [{ type: "archive", model: "team", id: "t1", archivedAt: 1, archivedBy: null }] },
    ],
  },
  {
    name: "tokens-eviction",
    description:
      "Losing a token drops the rows evaluation no longer grants (tombstoned at the stream position) and rejects their pending writes with AccessLost; regaining it asks for what the token grants, and the answer restores them.",
    steps: [
      access(["team.member|t1", "team.admin|t1"]),
      { do: "receive", packet: { syncId: "2", actions: [full("team", team("t1", "A"), 2), full("issue", issue("i1"), 2), full("issue", issue("i2", { hidden: true }), 2)] } },
      { do: "commit", transactionId: "tx1", operations: [update("issue", "i2", { title: "editing" })] },
      { do: "receive", packet: { syncId: "3", actions: [tokens([], ["team.admin|t1"])] } },
      { do: "receive", packet: { syncId: "4", actions: [full("issue", issue("i2", { hidden: true }), 2)] } },
      { do: "receive", packet: { syncId: "5", actions: [tokens(["team.admin|t1"])] } },
      (previous) => ({
        do: "answer",
        id: lastRequest(previous),
        result: answered(5, [{ actions: [full("issue", issue("i2", { hidden: true }), 2)] }], [...viewer, "team.member|t1", "team.admin|t1"]),
      }),
    ],
  },
  {
    name: "restricted-fields",
    description:
      "Restricted fields the server hides are undefined; a newer copy reveals them, and losing the token they're read through hides them again and keeps the row.",
    schema: "license.json",
    steps: [
      access(["team.member|t1", "license.owner|l2"], licensePlan),
      {
        do: "ingest",
        model: "license",
        rows: [
          [...toRowArray(licenseSchema.meta.license, { id: "l1", teamId: "t1", plan: "pro", key: null }), 1, ["key"]],
          [...toRowArray(licenseSchema.meta.license, { id: "l2", teamId: "t1", plan: "pro", key: "K-2" }), 1],
        ],
      },
      { do: "receive", packet: { syncId: "1", actions: [] } },
      { do: "receive", packet: { syncId: "2", actions: [tokens(["license.owner|l1"]), license({ id: "l1", teamId: "t1", plan: "pro", key: "K-1" }, 2)] } },
      { do: "commit", transactionId: "tx1", operations: [update("license", "l1", { plan: "team" })] },
      { do: "receive", packet: { syncId: "3", actions: [tokens([], ["license.owner|l1"])] } },
      { do: "receive", packet: { syncId: "4", actions: [license({ id: "l2", teamId: "t1", plan: "team", key: null }, 4, ["key"])] } },
    ],
  },
  {
    name: "reload",
    description:
      "A reload (the server can't catch the replica up, e.g. after a restore) takes the first copy of each row whatever its stamp, forgets the model's removals and drops the rows it doesn't return.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "9", actions: [full("issue", issue("i1", { title: "after the backup" }), 9), removed("issue", "i3", 9)] } },
      {
        do: "reload",
        model: "issue",
        rows: [row("issue", issue("i1", { title: "restored" }), 4), row("issue", issue("i3", { teamId: "t2", title: "restored" }), 3), row("issue", issue("i1", { title: "older copy" }), 2)],
      },
      { do: "receive", packet: { syncId: "10", actions: [full("issue", issue("i1", { title: "edited after the restore" }), 5)] } },
    ],
  },
  {
    name: "lazy-upserts",
    description: "An upsert for a lazy row not held is kept only when a coverage key includes it; held rows keep updating and deletes always apply.",
    steps: [
      ...withComments,
      { do: "receive", packet: { syncId: "2", actions: [full("comment", comment("c9", "i3"), 2)] } },
      { do: "receive", packet: { syncId: "3", actions: [full("comment", comment("c8", "i1"), 3)] } },
      { do: "receive", packet: { syncId: "5", actions: [full("comment", comment("c3", "i2", "edited"), 4), removed("comment", "c1", 5)] } },
      { do: "receive", packet: { syncId: "6", actions: [full("comment", comment("c3", "i3", "moved to an issue not loaded"), 6)] } },
    ],
  },
  {
    name: "load-coverage",
    description: "A load marks its covered load keys (the requested ones and the cascade's), which then let new rows in; its rows join the stream's interest.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "1", actions: [] } },
      { do: "finishLoad", result: loaded([full("comment", comment("c1", "i1"), 1)], [{ model: "comment", field: "issueId", key: "i1" }], 1) },
      { do: "receive", packet: { syncId: "3", actions: [full("comment", comment("c2", "i1"), 2), full("comment", comment("c3", "i2"), 3)] } },
    ],
  },
  {
    name: "load-stale",
    description: "A load answer read before the viewer's tokens last changed is not applied: the shell asks again.",
    steps: [
      ...member,
      { do: "receive", packet: { syncId: "4", actions: [tokens(["team.admin|t1"])] } },
      { do: "finishLoad", result: loaded([full("comment", comment("c4", "i3"), 3)], [{ model: "comment", field: "issueId", key: "i3" }], 3, issuesPlan, memberTokens) },
      { do: "finishLoad", result: loaded([full("comment", comment("c4", "i3"), 4)], [{ model: "comment", field: "issueId", key: "i3" }], 4, issuesPlan, [...memberTokens, "team.admin|t1"]) },
      { do: "finishLoad", result: null },
    ],
  },
  {
    name: "load-drops-missing",
    description:
      "A load answer drops held rows of the keys it completes that it doesn't return, unless the server sent them after it was read; an answer read behind the stream asks for a replay of its addresses.",
    steps: [
      ...withComments,
      { do: "receive", packet: { syncId: "5", actions: [full("comment", comment("c5", "i1"), 5)] } },
      { do: "finishLoad", result: loaded([full("comment", comment("c1", "i1"), 3)], [{ model: "comment", field: "issueId", key: "i1" }], 3) },
      { do: "replay", result: { id: "1", stamp: 6, actions: [full("comment", comment("c1", "i1", "edited behind the stream"), 4)] } },
      { do: "replay", result: { id: "1", stamp: 6, actions: [full("comment", comment("c1", "i1", "a replay applies once"), 6)] } },
    ],
  },
  {
    name: "replay-invalidated",
    description:
      "A replay that saw a bulk invalidation revalidates the answer's key and rows, and the rows the replay itself brought (one that moved out of the key stays covered by its id).",
    steps: [
      ...withComments,
      { do: "receive", packet: { syncId: "5", actions: [] } },
      { do: "finishLoad", result: loaded([full("comment", comment("c4", "i3"), 3)], [{ model: "comment", field: "issueId", key: "i3" }], 3) },
      {
        do: "replay",
        result: { id: "1", stamp: 6, actions: [full("comment", comment("c9", "i3", "new behind the stream"), 4), full("comment", comment("c9", "i1", "moved"), 5), { type: "invalidate", models: ["comment"] }] },
      },
    ],
  },
  {
    name: "replay-pruned",
    description: "A replay the server can't answer (its log was pruned past the answer's stamp) revalidates everything held.",
    steps: [
      ...withComments,
      { do: "receive", packet: { syncId: "5", actions: [] } },
      { do: "finishLoad", result: loaded([full("comment", comment("c4", "i3"), 3)], [{ model: "comment", field: "issueId", key: "i3" }], 3) },
      { do: "replay", result: { id: "1", stamp: 6, actions: null } },
    ],
  },
  {
    name: "revalidate-digests",
    description:
      "An invalidation of a lazy model revalidates its coverage keys and held rows, with digests of the held rows; an item answered `same` keeps them, rows an item no longer returns are removed.",
    steps: [
      ...member,
      { do: "receive", packet: { syncId: "4", actions: [{ type: "invalidate", models: ["comment"] }] } },
      (previous) => ({
        do: "answer",
        id: lastRequest(previous),
        result: answered(
          4,
          latestRequest(previous).request.items.map((item) => {
            if ("key" in item && item.key.key === "i1") return { same: true };
            if ("key" in item) return { actions: [full("comment", comment("c4", "i2"), 3)] };
            return { actions: [full("comment", comment("c1", "i1"), 1), full("comment", comment("c2", "i1"), 1)], removed: ["c3"] };
          }),
        ),
      }),
    ],
  },
  {
    name: "answer-tokens-from-session",
    description:
      "An answer that isn't stale names the viewer's tokens at its stamp: one it lacks (a claim the session lost, which the log doesn't carry) is dropped even when the stream is past the stamp, and nothing is asked again.",
    steps: [
      ...member,
      { do: "receive", packet: { syncId: "4", actions: [{ type: "invalidate", models: ["comment"] }] } },
      { do: "receive", packet: { syncId: "6", actions: [] } },
      (previous) => ({
        do: "answer",
        id: lastRequest(previous),
        result: answered(
          5,
          latestRequest(previous).request.items.map(() => ({ same: true })),
          memberTokens.filter((token) => token !== "team.member|t2"),
        ),
      }),
    ],
  },
  {
    name: "claim-values",
    description:
      "A rule comparing a column with a session claim names the token `claim:<name>|row[column]`: issues of the claimed team are visible, the others aren't. When the claim changes, the old team's issues leave and the replica asks for what the new value grants.",
    steps: [
      access(["team.member|t1", "team.member|t2", "claim:currentTeam|t1"], currentTeamPlan),
      ...seed,
      { do: "receive", packet: { syncId: "1", actions: [] } },
      { do: "receive", packet: { syncId: "2", actions: [tokens(["claim:currentTeam|t2"], ["claim:currentTeam|t1"])] } },
      (previous) => ({
        do: "answer",
        id: lastRequest(previous),
        result: answered(
          2,
          latestRequest(previous).request.items.map((item) => ("token" in item && item.models.includes("issue") ? { actions: [full("issue", issue("i3", { teamId: "t2" }), 1)] } : { actions: [] })),
          [...viewer, "team.member|t1", "team.member|t2", "claim:currentTeam|t2"],
          currentTeamPlan,
        ),
      }),
    ],
  },
  {
    name: "revalidate-stale",
    description: "A revalidation answer read before the viewer's tokens changed is asked again; one read under the current tokens applies.",
    steps: [
      ...member,
      { do: "receive", packet: { syncId: "4", actions: [{ type: "invalidate", models: ["issue"] }] } },
      { do: "receive", packet: { syncId: "5", actions: [tokens(["team.admin|t2"])] } },
      (previous) => ({ do: "answer", id: lastRequest(previous) - 1, result: answered(4, [{ actions: [full("issue", issue("i1", { assigneeId: "u1" }), 1)] }]) }),
      (previous) => ({
        do: "answer",
        id: lastRequest(previous),
        result: answered(6, [{ actions: [full("issue", issue("i1", { assigneeId: "u1" }), 1), full("issue", issue("i3", { teamId: "t2" }), 1)] }], [...memberTokens, "team.admin|t2"]),
      }),
    ],
  },
  {
    name: "plan-change",
    description: "A new plan revalidates everything held; stream packets wait for the answer, which adopts the plan, resumes the stream at its position and applies them.",
    steps: [
      ...member,
      { do: "receive", packet: { syncId: "4", actions: [{ type: "plan", hash: openPlan.hash }], plan: openPlan } },
      { do: "receive", packet: { syncId: "5", actions: [full("issue", issue("i2", { title: "while revalidating" }), 5)] } },
      (previous) => ({
        do: "answer",
        id: lastRequest(previous),
        result: answered(
          4,
          latestRequest(previous).request.items.map((item) =>
            "key" in item && item.key.model === "issue" ? { actions: [full("issue", issue("i1", { assigneeId: "u1" }), 1), full("issue", issue("i2"), 1), full("issue", issue("i3", { teamId: "t2" }), 1), full("issue", issue("i4", { hidden: true }), 3)] } : { same: true },
          ),
          memberTokens,
          openPlan,
        ),
      }),
    ],
  },
  {
    name: "answer-before-full",
    description:
      "An answer to a request sent before the last full revalidation is asked again even at the same stamp: read before the full one, it may hold older rows.",
    steps: [
      ...member,
      { do: "receive", packet: { syncId: "4", actions: [{ type: "invalidate", models: ["comment"] }] } },
      { do: "receive", packet: { syncId: "5", actions: [{ type: "plan", hash: openPlan.hash }], plan: openPlan } },
      (previous) => ({
        do: "answer",
        id: lastRequest(previous),
        result: answered(
          5,
          latestRequest(previous).request.items.map(() => ({ same: true })),
          memberTokens,
          openPlan,
        ),
      }),
      (previous) => ({
        do: "answer",
        id: lastRequest(previous) - 1,
        result: answered(5, [{ actions: [full("comment", comment("c1", "i1", "older"), 1)] }, { actions: [] }], memberTokens, openPlan),
      }),
    ],
  },
  {
    name: "missing-parent",
    description: "A row kept only through a parent that isn't on the device is staged: the replica reads it again by id and asks for the parent.",
    steps: [
      ...member,
      { do: "finishLoad", result: loaded([full("comment", comment("c7", "i7"), 1)], [{ model: "comment", field: "id", key: "c7" }], 1, issuesPlan, memberTokens) },
      (previous) => ({ do: "answer", id: lastRequest(previous), result: answered(2, [{ actions: [], removed: ["i7"] }]) }),
    ],
  },
  {
    name: "parent-gone-before-child",
    description:
      "A parent removed at one position fails the edges of rows held from before it, not of a row the server sent later: that row was readable then, so it is staged and read again by id (the answer brings the parent).",
    load: "all",
    steps: [
      ...member,
      { do: "receive", packet: { syncId: "2", actions: [removed("issue", "i2", 2)] } },
      { do: "receive", packet: { syncId: "3", actions: [full("comment", comment("c9", "i2"), 3)] } },
      (previous) => ({ do: "answer", id: lastRequest(previous), result: answered(3, [{ actions: [full("issue", issue("i2"), 3), full("comment", comment("c9", "i2"), 3)] }]) }),
    ],
  },
  {
    name: "lazy-replica",
    description: "With load: lazy every model is lazy: rows come in only through loads and the coverage they mark.",
    load: "lazy",
    steps: [
      { do: "receive", packet: { syncId: "1", actions: [full("team", team("t1", "A"), 1), full("user", user("u1", "Alice"), 1)] } },
      { do: "finishLoad", result: loaded([full("team", team("t1", "A"), 1)], [{ model: "team", field: null, key: null }, { model: "user", field: "id", key: "u2" }], 1) },
      { do: "receive", packet: { syncId: "3", actions: [full("team", team("t2", "B"), 2), full("user", user("u1", "Alice"), 2), full("user", user("u2", "Bob"), 3)] } },
    ],
  },
  {
    name: "all-replica",
    description: "With load: all every model is eager: upserts of rows of lazy models are kept without any coverage, and an invalidation revalidates the model whole.",
    load: "all",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "2", actions: [full("comment", comment("c9", "i3"), 2)] } },
      { do: "receive", packet: { syncId: "4", actions: [full("comment", comment("c9", "i3", "edited"), 3), removed("issue", "i2", 4)] } },
      { do: "receive", packet: { syncId: "5", actions: [{ type: "invalidate", models: ["comment"] }] } },
    ],
  },
  {
    name: "load-replays-outbox",
    description: "Loading persisted state re-expands the outbox: a pending delete hides cascading children and nulls references again.",
    steps: [
      {
        do: "load",
        rows: {
          user: [row("user", user("u1", "Alice"))],
          team: [row("team", team("t1", "A"))],
          issue: [row("issue", issue("i1", { assigneeId: "u1" })), row("issue", issue("i2"))],
          comment: [row("comment", comment("c1", "i2")), row("comment", comment("c2", "i2"))],
        },
        tokens: [...viewer, "team.member|t1"],
        plan: issuesPlan,
        syncId: "42",
        outbox: [
          { clientId: "client-a", clientTransactionId: "tx1", operations: [del("issue", "i2")] },
          { clientId: "client-a", clientTransactionId: "tx2", operations: [del("user", "u1")] },
        ],
      },
      { do: "receive", packet: { syncId: "43", actions: [removed("issue", "i2", 43)], confirmed: ["tx1"], rejected: [{ clientTransactionId: "tx2", code: "Forbidden", message: "no" }] } },
    ],
  },
  {
    name: "persist-deltas",
    description: "Only server-confirmed state is persisted, together with the sync id, the tokens and the plan.",
    steps: [
      access(["team.member|t1"]),
      { do: "receive", packet: { syncId: "1", actions: [full("team", team("t1", "A"), 1)] } },
      { do: "commit", transactionId: "tx1", operations: [update("team", "t1", { name: "B" })] },
      { do: "receive", packet: { syncId: "2", actions: [full("team", team("t1", "B"), 2)], confirmed: ["tx1"] } },
      { do: "receive", packet: { syncId: "3", actions: [removed("team", "t1", 3)] } },
      { do: "advance", syncId: "7" },
    ],
  },
];

/* ------------------------------------------------------------------------------------------------
 * Seeded random traces
 * ---------------------------------------------------------------------------------------------- */

function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomTrace(seedValue: number, length: number): StepInput[] {
  const rnd = prng(seedValue);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!;
  const issues = ["i1", "i2", "i3", "i4"];
  const comments = ["c1", "c2", "c3", "c4", "c5"];
  const steps: StepInput[] = [access(["team.member|t1", "team.member|t2"]), ...withComments, { do: "receive", packet: { syncId: "10", actions: [] } }];
  let tx = 0;
  let sync = 10;
  const sent: string[] = [];
  for (let i = 0; i < length; i++) {
    const r = rnd();
    const id = pick(issues);
    if (r < 0.15) steps.push({ do: "commit", transactionId: `tx${++tx}`, operations: [update("issue", id, { title: `t${i}`, ...(rnd() < 0.3 ? { hidden: rnd() < 0.5 } : {}) })] });
    else if (r < 0.22) steps.push({ do: "commit", transactionId: `tx${++tx}`, operations: [create("comment", comment(`n${i}`, id))] });
    else if (r < 0.28) steps.push({ do: "commit", transactionId: `tx${++tx}`, operations: [del(pick(["issue", "comment", "user"]), pick([id, pick(comments), "u1", "u2"]))] });
    else if (r < 0.34) steps.push({ do: "commit", transactionId: `tx${++tx}`, operations: [rnd() < 0.6 ? { type: "archive", model: "issue", id, archivedAt: i, archivedBy: "u1" } : { type: "unarchive", model: "issue", id }] });
    else if (r < 0.4) steps.push({ do: "draft", model: "issue", id, data: { title: `d${i}` } });
    else if (r < 0.44) steps.push({ do: "save", transactionId: `tx${++tx}`, rows: [["issue", id]] });
    else if (r < 0.52) {
      for (let t = 1; t <= tx; t++) if (!sent.includes(`tx${t}`)) sent.push(`tx${t}`);
      const target = sent.shift();
      if (target) steps.push({ do: "receive", packet: { syncId: String(++sync), actions: [], ...(rnd() < 0.8 ? { confirmed: [target] } : { rejected: [{ clientTransactionId: target, code: "Conflict", message: "x" }] }) } });
    } else if (r < 0.64) {
      sync++;
      steps.push({ do: "receive", packet: { syncId: String(sync), actions: [full("issue", issue(id, { title: `server ${i}`, teamId: rnd() < 0.8 ? "t1" : "t2", hidden: rnd() < 0.3, archivedAt: rnd() < 0.2 ? i : null }), sync - Math.floor(rnd() * 4))] } });
    } else if (r < 0.7) {
      sync++;
      steps.push({ do: "receive", packet: { syncId: String(sync), actions: [removed(pick(["issue", "comment"]), pick([id, pick(comments)]), sync)] } });
    } else if (r < 0.76) {
      const team = pick(["t1", "t2"]);
      const kind = pick(["team.member", "team.admin"]);
      steps.push({ do: "receive", packet: { syncId: String(++sync), actions: [rnd() < 0.5 ? tokens([`${kind}|${team}`]) : tokens([], [`${kind}|${team}`])] } });
    } else if (r < 0.84) steps.push({ do: "undo", transactionId: `tx${++tx}` });
    else if (r < 0.9) steps.push({ do: "redo", transactionId: `tx${++tx}` });
    else if (r < 0.95) steps.push({ do: "markCovered", model: "comment", field: "issueId", key: id });
    else {
      sync++;
      steps.push({ do: "receive", packet: { syncId: String(sync), actions: [full("comment", comment(pick(comments), id, `s${i}`), sync)] } });
    }
  }
  return steps;
}

/** Local writes only (no server input, no drafts): the server replays these as system transactions. */
function localTrace(seedValue: number, length: number): StepInput[] {
  const rnd = prng(seedValue);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!;
  const steps: StepInput[] = [
    ...seed,
    { do: "ingest", model: "comment", rows: [row("comment", comment("c1", "i1")), row("comment", comment("c2", "i1")), row("comment", comment("c3", "i2"))] },
    { do: "markCovered", model: "comment", field: "issueId", key: "i1" },
    { do: "markCovered", model: "comment", field: "issueId", key: "i2" },
  ];
  let tx = 0;
  for (let i = 0; i < length; i++) {
    const r = rnd();
    const id = pick(["i1", "i2", "i3", `n${Math.floor(rnd() * i)}`]);
    if (r < 0.25) steps.push({ do: "commit", transactionId: `tx${++tx}`, operations: [update("issue", id, { title: `t${i}`, assigneeId: pick([null, "u1", "u2"]) })] });
    else if (r < 0.37) steps.push({ do: "commit", transactionId: `tx${++tx}`, operations: [create("issue", issue(`n${i}`, { teamId: pick(["t1", "t2"]), assigneeId: pick([null, "u2"]) }))] });
    else if (r < 0.47) steps.push({ do: "commit", transactionId: `tx${++tx}`, operations: [create("comment", comment(`k${i}`, id))] });
    else if (r < 0.57) steps.push({ do: "commit", transactionId: `tx${++tx}`, operations: [del(pick(["issue", "issue", "comment", "user", "team"]), pick([id, "c1", "c3", "u1", "u2", "t2"]))] });
    else if (r < 0.67) steps.push({ do: "commit", transactionId: `tx${++tx}`, operations: [rnd() < 0.6 ? { type: "archive", model: "issue", id, archivedAt: i + 1, archivedBy: "u1" } : { type: "unarchive", model: "issue", id }] });
    else if (r < 0.82) steps.push({ do: "undo", transactionId: `tx${++tx}` });
    else steps.push({ do: "redo", transactionId: `tx${++tx}` });
  }
  return steps;
}

for (let i = 1; i <= 12; i++) scenarios.push({ name: `local-${String(i).padStart(2, "0")}`, description: `Seeded local-writes trace ${i} (also replayed by the server conformance test).`, steps: localTrace(i * 104729, 40) });

for (let i = 1; i <= 20; i++) scenarios.push({ name: `random-${String(i).padStart(2, "0")}`, description: `Seeded random trace ${i} (issues schema).`, steps: randomTrace(i * 7919, 60) });

/* ------------------------------------------------------------------------------------------------
 * Record
 * ---------------------------------------------------------------------------------------------- */

mkdirSync(`${root}/vectors`, { recursive: true });
for (const file of readdirSync(`${root}/vectors`)) rmSync(`${root}/vectors/${file}`);
for (const scenario of scenarios) {
  const vector = { name: scenario.name, description: scenario.description, schema: scenario.schema ?? "issues.json", clientId: "client-a", ...(scenario.load ? { load: scenario.load } : {}) };
  const replica = createReplica(schemas[vector.schema]!, vector);
  const steps: Step[] = [];
  for (const entry of scenario.steps) {
    let step = typeof entry === "function" ? entry(steps.map((done) => done.expect!)) : entry;
    if (step.do === "finishLoad" && step.result && step.result.tokens === null) step = { ...step, result: { ...step.result, tokens: [...replica.tokens].sort() } };
    steps.push({ ...step, expect: runStep(replica, step) });
  }
  const out: Vector = { ...vector, steps };
  // One step per line: compact, but diffs stay readable.
  const head = JSON.stringify({ ...out, steps: [] }).slice(0, -3);
  writeFileSync(`${root}/vectors/${scenario.name}.json`, `${head}[\n${steps.map((step) => JSON.stringify(step)).join(",\n")}\n]}\n`);
}
console.log(`${scenarios.length} vectors written`);

// The hashes every implementation must compute alike (`hashes.json`): schema ids (`schemaIdOf`), interest hashes
// (`interestHash`) and revalidation digests (`canonicalRow`, `Digest`).
const manifests: Record<string, Readonly<Record<string, string>>> = {
  empty: {},
  one: { issue: "3f2a9c1b" },
  "keys sorted, not in insertion order": { team: "9c1b3f2a", issue: "3f2a9c1b", comment: "0011aaff" },
  "non-ASCII hash text": { note: "é😀" },
  ...Object.fromEntries(Object.entries(schemas).map(([file, s]) => [file, s.manifest])),
};
const schemaIds = Object.entries(manifests).map(([name, manifest]) => ({ name, manifest, id: schemaIdOf(manifest) }));
const interests: Record<string, readonly string[]> = {
  empty: [],
  one: ["issue:i1"],
  "every address form": ["issue:i1", "comment.issueId=i1", "team:*"],
  "the same set in another order": ["team:*", "comment.issueId=i1", "issue:i1"],
  "non-ASCII (UTF-16 code units)": ["note.title=é😀"],
};
const interestHashes = Object.entries(interests).map(([name, addresses]) => ({ name, addresses, hash: interestHash(addresses) }));
type DigestRow = { model: string; id: string; fields: string[]; values: unknown[]; hidden?: string[] };
const digestCases: Record<string, DigestRow[]> = {
  "no rows": [],
  "one row": [{ model: "issue", id: "i1", fields: ["id", "title", "done"], values: ["i1", "First", false] }],
  "nested objects: keys sorted": [{ model: "issue", id: "i1", fields: ["id", "title", "meta"], values: ["i1", 'Héllo "q"', { b: 1, a: [true, null] }] }],
  "hidden restricted fields": [{ model: "user", id: "u1", fields: ["id", "name", "salary"], values: ["u1", "Ann", null], hidden: ["salary"] }],
  "numbers, decimals and timestamps": [{ model: "payment", id: "p1", fields: ["id", "amount", "count", "paidAt"], values: ["p1", "12.50", 3, 1767225600000] }],
  "several rows, in any order": [
    { model: "issue", id: "i2", fields: ["id", "title"], values: ["i2", "Second"] },
    { model: "issue", id: "i1", fields: ["id", "title"], values: ["i1", "First"] },
    { model: "comment", id: "c1", fields: ["id", "body"], values: ["c1", "😀"] },
  ],
};
const rowDigests = Object.entries(digestCases).map(([name, rows]) => {
  const digest = new Digest();
  const encoded = rows.map((row) => {
    const encoding = canonicalRow(row.fields, row.values, row.hidden);
    digest.add(row.model, row.id, encoding);
    return { ...row, encoded: encoding };
  });
  return { name, rows: encoded, digest: digest.toString() };
});
writeFileSync(`${root}/hashes.json`, `${JSON.stringify({ schemaIds, interestHashes, rowDigests }, null, 2)}\n`);

export type { WireTransaction };
