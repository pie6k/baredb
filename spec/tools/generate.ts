/**
 * Regenerates `spec/schemas/*.json` and `spec/vectors/*.json` from the reference implementation
 * (`@clientdb/core`). Run with `yarn spec:generate`; CI checks the committed files are up to date.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { agencySchema, issuesSchema } from "@clientdb/fixtures";
import { createSchema, exportSchema, model, t, type AnySchema } from "@clientdb/schema";
import { createReplica, runStep, toRowArray, type Operation, type Step, type StepInput, type SyncAction, type Vector, type WireTransaction } from "@clientdb/core";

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
 * Fixtures for the issues schema
 * ---------------------------------------------------------------------------------------------- */

const meta = issuesSchema.meta;
const row = (model: keyof typeof meta, data: Record<string, unknown>, revision = 1, groups: string[] | null = null) => [...toRowArray(meta[model]!, data), revision, groups];
const user = (id: string, name: string) => ({ id, name });
const team = (id: string, name: string) => ({ id, name });
const issue = (id: string, extra: Record<string, unknown> = {}) => ({ id, teamId: "t1", title: `Issue ${id}`, hidden: false, assigneeId: null, updatedAt: 1000, archivedAt: null, archivedBy: null, ...extra });
const comment = (id: string, issueId: string, body = `c ${id}`) => ({ id, issueId, body });
const cascadesRow = (model: keyof typeof cascadesSchema.meta, data: Record<string, unknown>) => [...toRowArray(cascadesSchema.meta[model]!, data), 1, null];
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
const agencyRow = (model: keyof typeof agencySchema.meta, data: Record<string, unknown>) => [...toRowArray(agencySchema.meta[model]!, data), 1, null];
const full = (model: keyof typeof meta, data: Record<string, unknown>, revision: number, groups?: string[]): SyncAction => ({
  type: "upsert",
  model,
  id: data.id as string,
  revision,
  row: toRowArray(meta[model]!, data),
  ...(groups ? { groups } : {}),
});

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
const update = (model: string, id: string, data: Record<string, unknown>): Operation => ({ type: "update", model, id, data });
const del = (model: string, id: string): Operation => ({ type: "delete", model, id });
const create = (model: keyof typeof meta, data: Record<string, unknown>): Operation => ({ type: "create", model, id: data.id as string, data });

const license = (data: Record<string, unknown>, revision: number, groups: string[], fieldGroups: Record<string, string[]>): SyncAction => ({
  type: "upsert",
  model: "license",
  id: data.id as string,
  revision,
  row: toRowArray(licenseSchema.meta.license, data),
  groups,
  fieldGroups,
});

const scenarios: { name: string; description: string; schema?: string; load?: "lazy" | "all"; steps: StepInput[] }[] = [
  { name: "ingest", description: "Bulk ingest creates visible rows with revisions and groups.", steps: seed },
  {
    name: "create-confirm",
    description: "A local create is visible and in the outbox until confirmed; the server row becomes the base.",
    steps: [
      ...seed,
      { do: "commit", transactionId: "tx1", operations: [create("issue", issue("i9", { title: "New" }))] },
      { do: "receive", packet: { syncId: "5", actions: [full("issue", issue("i9", { title: "New" }), 7)], confirmed: ["tx1"] } },
    ],
  },
  {
    name: "rebase",
    description: "Pending writes stay on top of newer server state (per field) until confirmed.",
    steps: [
      ...seed,
      { do: "commit", transactionId: "tx1", operations: [update("issue", "i1", { title: "Local" })] },
      { do: "receive", packet: { syncId: "2", actions: [full("issue", issue("i1", { assigneeId: "u1", hidden: true }), 3)] } },
      { do: "commit", transactionId: "tx2", operations: [update("issue", "i1", { title: "Local 2" })] },
      { do: "receive", packet: { syncId: "3", actions: [full("issue", issue("i1", { assigneeId: "u1", hidden: true, title: "Local" }), 4)], confirmed: ["tx1"] } },
      { do: "receive", packet: { syncId: "4", actions: [full("issue", issue("i1", { assigneeId: "u1", hidden: true, title: "Local 2" }), 5)], confirmed: ["tx2"] } },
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
    name: "stale-revisions",
    description: "Server rows apply only when their revision is newer.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "2", actions: [full("issue", issue("i2", { title: "v10" }), 10)] } },
      { do: "receive", packet: { syncId: "3", actions: [full("issue", issue("i2", { title: "v5" }), 5)] } },
      { do: "receive", packet: { syncId: "4", actions: [full("issue", issue("i2", { title: "v10 again" }), 10, ["team.member|t1"])] } },
    ],
  },
  {
    name: "tombstones",
    description: "A server delete leaves a tombstone: older upserts can't resurrect the row, newer ones can.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "2", actions: [{ type: "delete", model: "issue", id: "i1", revision: 10 }] } },
      { do: "receive", packet: { syncId: "3", actions: [full("issue", issue("i1"), 5)] } },
      { do: "receive", packet: { syncId: "4", actions: [full("issue", issue("i1", { title: "back" }), 11)] } },
    ],
  },
  {
    name: "server-delete-cascade",
    description: "A server delete removes the rows that cascade from it locally and tombstones them.",
    steps: [...withComments, { do: "receive", packet: { syncId: "2", actions: [{ type: "delete", model: "issue", id: "i1", revision: 9 }] } }, { do: "receive", packet: { syncId: "3", actions: [full("comment", comment("c1", "i1"), 2)] } }],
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
    name: "groups-eviction",
    description: "Losing a group evicts rows seen only through it and rejects their pending writes with AccessLost; re-delivery restores them.",
    steps: [
      { do: "receive", packet: { syncId: "1", actions: [{ type: "groups", add: ["team.member|t1", "team.admin|t1"], remove: [] }] } },
      { do: "receive", packet: { syncId: "2", actions: [full("issue", issue("i1"), 3, ["team.member|t1"]), full("issue", issue("i2", { hidden: true }), 4, ["team.admin|t1"])] } },
      { do: "commit", transactionId: "tx1", operations: [update("issue", "i2", { title: "editing" })] },
      { do: "receive", packet: { syncId: "3", actions: [{ type: "groups", add: [], remove: ["team.admin|t1"] }] } },
      { do: "receive", packet: { syncId: "4", actions: [{ type: "groups", add: ["team.admin|t1"], remove: [] }, full("issue", issue("i2", { hidden: true }), 4, ["team.admin|t1"])] } },
    ],
  },
  {
    name: "restricted-fields",
    description:
      "Restricted fields missing from fieldGroups are hidden (undefined); a same-revision re-delivery reveals them, losing every group they're read through hides them and keeps the row.",
    schema: "license.json",
    steps: [
      {
        do: "ingest",
        model: "license",
        rows: [
          [...toRowArray(licenseSchema.meta.license, { id: "l1", teamId: "t1", plan: "pro", key: null }), 1, ["team.member|t1"], {}],
          [...toRowArray(licenseSchema.meta.license, { id: "l2", teamId: "t1", plan: "pro", key: "K-2" }), 1, ["team.member|t1"], { key: ["license.owner|l2"] }],
        ],
      },
      { do: "receive", packet: { syncId: "1", actions: [{ type: "groups", add: ["team.member|t1", "license.owner|l2"], remove: [] }] } },
      { do: "receive", packet: { syncId: "2", actions: [{ type: "groups", add: ["license.owner|l1"], remove: [] }, license({ id: "l1", teamId: "t1", plan: "pro", key: "K-1" }, 1, ["team.member|t1"], { key: ["license.owner|l1"] })] } },
      { do: "commit", transactionId: "tx1", operations: [update("license", "l1", { plan: "team" })] },
      { do: "receive", packet: { syncId: "3", actions: [{ type: "groups", add: [], remove: ["license.owner|l1"] }] } },
      { do: "receive", packet: { syncId: "4", actions: [license({ id: "l2", teamId: "t1", plan: "team", key: null }, 2, ["team.member|t1"], {})] } },
    ],
  },
  {
    name: "moved-delete",
    description: "A moved delete evicts only that row (no cascade, no tombstone).",
    steps: [
      ...withComments,
      { do: "receive", packet: { syncId: "2", actions: [{ type: "delete", model: "issue", id: "i1", revision: 5, moved: true }] } },
      { do: "receive", packet: { syncId: "3", actions: [full("issue", issue("i1", { title: "moved back" }), 6)] } },
    ],
  },
  {
    name: "reload",
    description: "After an invalidation, rows the reload doesn't return are dropped.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "2", actions: [{ type: "invalidate", model: "issue" }] } },
      { do: "reload", model: "issue", packet: { syncId: null, actions: [full("issue", issue("i1", { title: "reloaded" }), 2)] } },
    ],
  },
  {
    name: "lazy-upserts",
    description: "An upsert for a lazy row not held is kept only when a coverage matches it; held rows keep updating and deletes always apply.",
    steps: [
      ...withComments,
      { do: "receive", packet: { syncId: "2", actions: [full("comment", comment("c9", "i3"), 2)] } },
      { do: "receive", packet: { syncId: "3", actions: [full("comment", comment("c8", "i1"), 3)] } },
      { do: "receive", packet: { syncId: "4", actions: [full("comment", comment("c3", "i2", "edited"), 4), { type: "delete", model: "comment", id: "c1", revision: 5 }] } },
      { do: "receive", packet: { syncId: "5", actions: [full("comment", comment("c3", "i3", "moved to an issue not loaded"), 6)] } },
    ],
  },
  {
    name: "load-coverage",
    description: "A load marks its covered load keys (the requested ones and the cascade's), which then let new rows in.",
    steps: [
      ...seed,
      { do: "beginLoad" },
      { do: "finishLoad", result: { actions: [full("comment", comment("c1", "i1"), 1)], covered: [{ model: "comment", field: "issueId", key: "i1" }] } },
      { do: "receive", packet: { syncId: "2", actions: [full("comment", comment("c2", "i1"), 2), full("comment", comment("c3", "i2"), 3)] } },
    ],
  },
  {
    name: "granted-groups-covered",
    description: "A packet granting groups carries the load keys its rows cover: they are marked after the groups change (which drops older coverage) and before the rows, so the rows are kept and later upserts of those keys too.",
    steps: [
      ...withComments,
      {
        do: "receive",
        packet: { syncId: "2", actions: [{ type: "groups", add: ["claim:staff|*"], remove: [] }, full("comment", comment("c4", "i3"), 4, ["claim:staff|*"])], covered: [{ model: "comment", field: "issueId", key: "i3" }] },
      },
      { do: "receive", packet: { syncId: "3", actions: [full("comment", comment("c5", "i3"), 5, ["claim:staff|*"]), full("comment", comment("c6", "i1"), 6)] } },
    ],
  },
  {
    name: "load-in-flight",
    description: "Upserts skipped while a load is in flight apply when its coverage matches them, and are dropped when it fails.",
    steps: [
      ...seed,
      { do: "beginLoad" },
      { do: "receive", packet: { syncId: "2", actions: [full("comment", comment("c5", "i3"), 5)] } },
      { do: "finishLoad", result: { actions: [full("comment", comment("c4", "i3"), 4)], covered: [{ model: "comment", field: "issueId", key: "i3" }] } },
      { do: "beginLoad" },
      { do: "receive", packet: { syncId: "3", actions: [full("comment", comment("c6", "i2"), 6)] } },
      { do: "finishLoad", result: null },
    ],
  },
  {
    name: "load-in-flight-groups-lost",
    description: "Upserts skipped while a load is in flight that reach the viewer only through groups it lost meanwhile never apply; the others still do.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "2", actions: [{ type: "groups", add: ["claim:staff|*", "team|t2"], remove: [] }] } },
      { do: "beginLoad" },
      { do: "receive", packet: { syncId: "3", actions: [full("comment", comment("c5", "i3"), 5, ["claim:staff|*"]), full("comment", comment("c6", "i3"), 6, ["claim:staff|*", "team|t2"])] } },
      { do: "receive", packet: { syncId: null, actions: [{ type: "groups", add: [], remove: ["claim:staff|*"] }] } },
      { do: "finishLoad", result: { actions: [], covered: [{ model: "comment", field: "issueId", key: "i3" }] } },
    ],
  },
  {
    name: "moved-delete-in-flight",
    description: "A moved delete of a row not held keeps a load answer computed before the move from bringing the row back; the row comes back at the revision it moved with.",
    steps: [
      ...seed,
      { do: "beginLoad" },
      { do: "receive", packet: { syncId: "2", actions: [{ type: "delete", model: "comment", id: "c4", revision: 6, moved: true }] } },
      { do: "finishLoad", result: { actions: [full("comment", comment("c4", "i3"), 5)], covered: [{ model: "comment", field: "issueId", key: "i3" }] } },
      { do: "receive", packet: { syncId: "3", actions: [full("comment", comment("c4", "i3", "back"), 6)] } },
    ],
  },
  {
    name: "load-drops-missing",
    description: "A load answer drops held rows of the keys it completes that it no longer holds, unless the server sent them after the load was asked.",
    steps: [
      ...withComments,
      { do: "beginLoad" },
      { do: "receive", packet: { syncId: "2", actions: [full("comment", comment("c5", "i1"), 5)] } },
      { do: "finishLoad", result: { actions: [full("comment", comment("c1", "i1"), 1)], covered: [{ model: "comment", field: "issueId", key: "i1" }] } },
    ],
  },
  {
    name: "replace-reload",
    description: "A replacing reload (the server can't catch the replica up, e.g. after a restore) takes the first copy of each row whatever its revision and forgets the model's deletes.",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "2", actions: [full("issue", issue("i1", { title: "after the backup" }), 9), { type: "delete", model: "issue", id: "i3", revision: 9 }] } },
      { do: "reload", model: "issue", replace: true, packet: { syncId: null, actions: [full("issue", issue("i1", { title: "restored" }), 4), full("issue", issue("i3", { teamId: "t2", title: "restored" }), 3), full("issue", issue("i1", { title: "older copy" }), 2)] } },
      { do: "receive", packet: { syncId: "3", actions: [full("issue", issue("i1", { title: "edited after the restore" }), 5)] } },
    ],
  },
  {
    name: "lazy-replica",
    description: "With load: lazy every model is lazy: rows come in only through loads and the coverage they mark.",
    load: "lazy",
    steps: [
      { do: "receive", packet: { syncId: "1", actions: [{ type: "groups", add: ["g"], remove: [] }, full("team", team("t1", "A"), 1, ["g"]), full("user", user("u1", "Alice"), 1, ["g"])] } },
      { do: "beginLoad" },
      { do: "finishLoad", result: { actions: [full("team", team("t1", "A"), 1, ["g"])], covered: [{ model: "team", field: null, key: null }, { model: "user", field: "id", key: "u2" }] } },
      { do: "receive", packet: { syncId: "2", actions: [full("team", team("t2", "B"), 2, ["g"]), full("user", user("u1", "Alice"), 2, ["g"]), full("user", user("u2", "Bob"), 3, ["g"])] } },
    ],
  },
  {
    name: "all-replica",
    description: "With load: all every model is eager: upserts of rows of lazy models are kept without any coverage, and a whole-model invalidation reloads the model whole.",
    load: "all",
    steps: [
      ...seed,
      { do: "receive", packet: { syncId: "1", actions: [full("comment", comment("c9", "i3"), 2)] } },
      { do: "receive", packet: { syncId: "2", actions: [full("comment", comment("c9", "i3", "edited"), 3), { type: "delete", model: "issue", id: "i2", revision: 4 }] } },
      { do: "receive", packet: { syncId: "3", actions: [{ type: "invalidate", model: "comment" }] } },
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
        groups: ["team.member|t1"],
        syncId: "42",
        outbox: [
          { clientId: "client-a", clientTransactionId: "tx1", operations: [del("issue", "i2")] },
          { clientId: "client-a", clientTransactionId: "tx2", operations: [del("user", "u1")] },
        ],
      },
      { do: "receive", packet: { syncId: "43", actions: [{ type: "delete", model: "issue", id: "i2", revision: 50 }], confirmed: ["tx1"], rejected: [{ clientTransactionId: "tx2", code: "Forbidden", message: "no" }] } },
    ],
  },
  {
    name: "persist-deltas",
    description: "Only server-confirmed state is persisted, together with the sync id and groups.",
    steps: [
      { do: "receive", packet: { syncId: "1", actions: [{ type: "groups", add: ["g"], remove: [] }, full("team", team("t1", "A"), 1, ["g"])] } },
      { do: "commit", transactionId: "tx1", operations: [update("team", "t1", { name: "B" })] },
      { do: "receive", packet: { syncId: "2", actions: [full("team", team("t1", "B"), 2, ["g"])], confirmed: ["tx1"] } },
      { do: "receive", packet: { syncId: "3", actions: [{ type: "delete", model: "team", id: "t1", revision: 3 }] } },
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
  const steps: StepInput[] = [
    ...seed,
    { do: "ingest", model: "comment", rows: [row("comment", comment("c1", "i1")), row("comment", comment("c2", "i1")), row("comment", comment("c3", "i2"))] },
  ];
  let tx = 0;
  let revision = 10;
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
    } else if (r < 0.64) steps.push({ do: "receive", packet: { syncId: String(++sync), actions: [full("issue", issue(id, { title: `server ${i}`, hidden: rnd() < 0.3, archivedAt: rnd() < 0.2 ? i : null }), (revision += 1 + Math.floor(rnd() * 3)) - Math.floor(rnd() * 4), rnd() < 0.5 ? ["g1"] : ["g2"])] } });
    else if (r < 0.7) steps.push({ do: "receive", packet: { syncId: String(++sync), actions: [{ type: "delete", model: pick(["issue", "comment"]), id: pick([id, pick(comments)]), revision: ++revision, ...(rnd() < 0.5 ? { moved: true } : {}) }] } });
    else if (r < 0.76) steps.push({ do: "receive", packet: { syncId: String(++sync), actions: [{ type: "groups", add: rnd() < 0.5 ? ["g1", "g2"] : [], remove: rnd() < 0.5 ? [pick(["g1", "g2"])] : [] }] } });
    else if (r < 0.84) steps.push({ do: "undo", transactionId: `tx${++tx}` });
    else if (r < 0.9) steps.push({ do: "redo", transactionId: `tx${++tx}` });
    else if (r < 0.95) steps.push({ do: "markCovered", model: "comment", field: "issueId", key: id });
    else steps.push({ do: "receive", packet: { syncId: String(++sync), actions: [full("comment", comment(pick(comments), id, `s${i}`), ++revision)] } });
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
  const steps: Step[] = scenario.steps.map((step) => ({ ...step, expect: runStep(replica, step) }));
  const out: Vector = { ...vector, steps };
  // One step per line: compact, but diffs stay readable.
  const head = JSON.stringify({ ...out, steps: [] }).slice(0, -3);
  writeFileSync(`${root}/vectors/${scenario.name}.json`, `${head}[\n${steps.map((step) => JSON.stringify(step)).join(",\n")}\n]}\n`);
}
console.log(`${scenarios.length} vectors written`);

export type { WireTransaction };
