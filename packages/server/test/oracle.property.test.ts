import fc from "fast-check";
import { expect, it } from "vitest";
import type { ClientDb, SyncPacket } from "@clientdb/client";
import { agencySchema, type AgencySchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { connectClient, MemoryData, RuleInterpreter, type Connection, type ConnectedClient, type RowObject, type SyncEngine } from "@clientdb/server";
import { agencyPermissions } from "./agency";
import { describePg, freshEngine } from "./pg";
import { buildWorld, worldShape, type World } from "./world";

const tenant = "prop";
const MODELS = Object.keys(agencySchema.meta);

/** Every row currently in Postgres, loaded into the in-memory oracle. */
async function loadOracle(engine: SyncEngine): Promise<MemoryData> {
  const data = new MemoryData();
  for (const model of MODELS) {
    const meta = agencySchema.meta[model as keyof typeof agencySchema.meta];
    const result = await engine.pool.query(`SELECT * FROM "m_${model}" WHERE tenant_id = $1`, [tenant]);
    for (const record of result.rows) data.put(model, Object.fromEntries(meta.fieldNames.map((f) => [f, record[f] ?? null])));
  }
  return data;
}

type Command = (ctx: { engine: SyncEngine; world: World; data: MemoryData; pick: (n: number) => number }) => Promise<string | null>;

const choose = <T>(items: readonly T[], pick: (n: number) => number): T | undefined => (items.length ? items[pick(items.length)] : undefined);

/** Permission-relevant writes, applied as the system so every step changes visibility rather than failing checks. */
const commands: Record<string, Command> = {
  memberRole: async ({ engine, data, pick }) => {
    const m = choose(data.all("member"), pick);
    if (!m) return null;
    const role = choose(["owner", "admin", "staff", "guest"] as const, pick)!;
    const orgId = role === "guest" ? (choose(data.all("clientOrg"), pick)?.id ?? null) : null;
    await engine.systemWrite(tenant, [{ op: "update", model: "member", id: m.id as string, data: { role, orgId } }]);
    return `member ${m.name} → ${role}`;
  },
  memberStatus: async ({ engine, data, pick }) => {
    const m = choose(data.all("member"), pick);
    if (!m) return null;
    const status = m.status === "active" ? "suspended" : "active";
    await engine.systemWrite(tenant, [{ op: "update", model: "member", id: m.id as string, data: { status } }]);
    return `member ${m.name} ${status}`;
  },
  addMembership: async ({ engine, data, pick }) => {
    const m = choose(data.all("member"), pick);
    const t = choose(data.all("team"), pick);
    if (!m || !t || data.all("teamMembership").some((x) => x.memberId === m.id && x.teamId === t.id)) return null;
    const role = choose(["lead", "member"] as const, pick)!;
    const id = generateId();
    await engine.systemWrite(tenant, [{ op: "create", model: "teamMembership", id, data: { id, memberId: m.id, teamId: t.id, role } }]);
    return `${m.name} joins ${t.name} as ${role}`;
  },
  removeMembership: async ({ engine, data, pick }) => {
    const tm = choose(data.all("teamMembership"), pick);
    if (!tm) return null;
    await engine.systemWrite(tenant, [{ op: "delete", model: "teamMembership", id: tm.id as string }]);
    return `membership ${tm.id} removed`;
  },
  membershipRole: async ({ engine, data, pick }) => {
    const tm = choose(data.all("teamMembership"), pick);
    if (!tm) return null;
    await engine.systemWrite(tenant, [{ op: "update", model: "teamMembership", id: tm.id as string, data: { role: tm.role === "lead" ? "member" : "lead" } }]);
    return `membership ${tm.id} role flip`;
  },
  teamVisibility: async ({ engine, data, pick }) => {
    const t = choose(data.all("team"), pick);
    if (!t) return null;
    await engine.systemWrite(tenant, [{ op: "update", model: "team", id: t.id as string, data: { visibility: t.visibility === "open" ? "private" : "open" } }]);
    return `team ${t.name} visibility flip`;
  },
  moveProject: async ({ engine, data, pick }) => {
    const p = choose(data.all("project"), pick);
    const t = choose(data.all("team"), pick);
    if (!p || !t) return null;
    await engine.systemWrite(tenant, [{ op: "update", model: "project", id: p.id as string, data: { teamId: t.id } }]);
    return `project ${p.name} → team ${t.name}`;
  },
  publicLink: async ({ engine, data, pick }) => {
    const p = choose(data.all("project"), pick);
    if (!p) return null;
    await engine.systemWrite(tenant, [{ op: "update", model: "project", id: p.id as string, data: { publicLink: !p.publicLink } }]);
    return `project ${p.name} publicLink flip`;
  },
  share: async ({ engine, data, pick }) => {
    const p = choose(data.all("project"), pick);
    const o = choose(data.all("clientOrg"), pick);
    if (!p || !o) return null;
    const existing = data.all("projectShare").find((s) => s.projectId === p.id && s.orgId === o.id);
    if (existing) await engine.systemWrite(tenant, [{ op: "delete", model: "projectShare", id: existing.id as string }]);
    else {
      const id = generateId();
      await engine.systemWrite(tenant, [{ op: "create", model: "projectShare", id, data: { id, projectId: p.id, orgId: o.id } }]);
    }
    return `share ${p.name}/${o.name} toggled`;
  },
  taskSensitivity: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    if (!task) return null;
    const sensitivity = choose(["normal", "restricted", "confidential"] as const, pick)!;
    await engine.systemWrite(tenant, [{ op: "update", model: "task", id: task.id as string, data: { sensitivity, clientVisible: pick(2) === 0 } }]);
    return `task ${task.title} → ${sensitivity}`;
  },
  taskAssignee: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    if (!task) return null;
    const assignee = pick(3) === 0 ? null : (choose(data.all("member"), pick)?.id ?? null);
    await engine.systemWrite(tenant, [{ op: "update", model: "task", id: task.id as string, data: { assigneeId: assignee } }]);
    return `task ${task.title} assignee change`;
  },
  moveTask: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    const p = choose(data.all("project"), pick);
    if (!task || !p) return null;
    await engine.systemWrite(tenant, [{ op: "update", model: "task", id: task.id as string, data: { projectId: p.id } }]);
    return `task ${task.title} → project ${p.name}`;
  },
  watcher: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    const m = choose(data.all("member"), pick);
    if (!task || !m) return null;
    const existing = data.all("taskWatcher").find((w) => w.taskId === task.id && w.memberId === m.id);
    if (existing) await engine.systemWrite(tenant, [{ op: "delete", model: "taskWatcher", id: existing.id as string }]);
    else {
      const id = generateId();
      await engine.systemWrite(tenant, [{ op: "create", model: "taskWatcher", id, data: { id, taskId: task.id, memberId: m.id } }]);
    }
    return `watcher ${m.name}/${task.title} toggled`;
  },
  commentInternal: async ({ engine, data, pick }) => {
    const c = choose(data.all("comment"), pick);
    if (!c) return null;
    await engine.systemWrite(tenant, [{ op: "update", model: "comment", id: c.id as string, data: { internal: !c.internal } }]);
    return `comment ${c.id} internal flip`;
  },
  addComment: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    const m = choose(data.all("member"), pick);
    if (!task || !m) return null;
    const id = generateId();
    await engine.systemWrite(tenant, [{ op: "create", model: "comment", id, data: { id, taskId: task.id, authorId: m.id, body: "new", internal: pick(2) === 0 } }]);
    return `comment on ${task.title}`;
  },
  deleteTask: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    if (!task) return null;
    await engine.systemWrite(tenant, [{ op: "delete", model: "task", id: task.id as string }]);
    return `task ${task.title} deleted`;
  },
};

const commandNames = Object.keys(commands);

interface Viewer {
  readonly id: string | null;
  readonly client: ConnectedClient<AgencySchema>;
  online: boolean;
}

function localRows(db: ClientDb<AgencySchema>, model: string): Map<string, RowObject> {
  const store = db.core.stores[model]!;
  const out = new Map<string, RowObject>();
  for (const rec of store.recs.values()) if (rec.visible) out.set(rec.id, db.core.toObject(store.meta, rec.data));
  return out;
}

async function loadPartials(viewer: Viewer) {
  const db = viewer.client.db;
  for (const task of db.task.includeArchived().all) await task.comments.load();
  for (const comment of db.comment.includeArchived().all) await comment.attachments.load();
}

describePg("oracle property: every client sees exactly what the rules allow, and nothing leaks", () => {
  it(
    "random agency worlds × random permission-relevant writes",
    async () => {
      await fc.assert(
        fc.asyncProperty(worldShape, fc.array(fc.tuple(fc.constantFrom(...commandNames), fc.array(fc.nat(), { minLength: 6, maxLength: 6 }), fc.nat({ max: 9 })), { minLength: 3, maxLength: 8 }), async (shape, steps) => {
          const deliveries: { connection: Connection; packet: SyncPacket }[] = [];
          const env = await freshEngine(agencySchema, agencyPermissions, { onDeliver: (connection, packet) => deliveries.push({ connection, packet }) });
          try {
            const { engine } = env;
            const world = buildWorld(shape);
            const order = ["clientOrg", "member", "memberPrivate", "team", "teamMembership", "project", "projectShare", "task", "taskWatcher", "comment", "attachment", "timeEntry", "timeRate"];
            await engine.systemWrite(tenant, order.flatMap((model) => world.rows[model]!.map((row) => ({ op: "create" as const, model, id: row.id as string, data: row }))));
            await engine.idle();

            const viewers: Viewer[] = [];
            for (const id of [...world.memberIds, null]) {
              viewers.push({ id, client: await connectClient(engine, { schema: agencySchema, tenantId: tenant, viewerId: id }), online: true });
            }
            const connectionViewer = new Map<Connection, string | null>();
            const refreshConnections = () => {
              for (const v of viewers) connectionViewer.set(v.client.connection, v.id);
            };
            refreshConnections();

            const check = async (label: string, full: boolean, leaksOnly = false) => {
              await engine.idle();
              const data = await loadOracle(engine);
              const oracle = new RuleInterpreter(agencyPermissions, data);
              // No leaks: every delivered row payload is visible to its recipient in the current state.
              for (const { connection, packet } of deliveries.splice(0)) {
                const viewerId = connectionViewer.get(connection) ?? null;
                for (const action of packet.actions) {
                  if (action.type !== "upsert") continue;
                  const row = data.get(action.model, action.id);
                  if (!row) continue;
                  if (!(await oracle.canRead(action.model, row, { id: viewerId }))) {
                    throw new Error(`[${label}] leak: ${action.model} ${action.id} delivered to ${viewerId} with groups ${JSON.stringify(action.groups)}; connection groups ${JSON.stringify([...connection.groups])}; delivered ${JSON.stringify(action.data)}; now ${JSON.stringify(row)}; packet ${packet.syncId}`);
                  }
                }
              }
              if (leaksOnly) return;
              for (const viewer of viewers) {
                if (!viewer.online) continue;
                if (full) await loadPartials(viewer);
                await engine.idle();
                for (const model of MODELS) {
                  const meta = agencySchema.meta[model as keyof typeof agencySchema.meta];
                  const partial = typeof meta.load === "object";
                  const local = localRows(viewer.client.db, model);
                  const expected = new Map<string, RowObject>();
                  for (const row of data.all(model)) if (await oracle.canRead(model, row, { id: viewer.id })) expected.set(row.id as string, row);
                  for (const id of local.keys()) {
                    if (!expected.has(id)) throw new Error(`[${label}] viewer ${viewer.id} holds invisible ${model} ${id}`);
                  }
                  if (partial && !full) continue;
                  for (const [id, row] of expected) {
                    const mine = local.get(id);
                    if (!mine) throw new Error(`[${label}] viewer ${viewer.id} is missing ${model} ${id}`);
                    expect(mine, `[${label}] ${model} ${id} for ${viewer.id}`).toEqual(row);
                  }
                }
              }
            };

            await check("bootstrap", true);
            for (const [name, seeds, offline] of steps) {
              // Occasionally take a viewer offline and bring another back (catch-up path).
              const target = viewers[offline % viewers.length]!;
              if (offline < 2 && target.online && target.id !== null) {
                target.client.disconnect();
                target.online = false;
              } else if (!target.online) {
                await target.client.reconnect();
                target.online = true;
                refreshConnections();
                await check(`reconnect before ${name}`, false, true);
              }
              let i = 0;
              const pick = (n: number) => seeds[i++ % seeds.length]! % n;
              const data = await loadOracle(engine);
              const label = (await commands[name]!({ engine, world, data, pick })) ?? `${name} (no-op)`;
              await check(label, false);
            }
            for (const viewer of viewers) {
              if (!viewer.online) {
                await viewer.client.reconnect();
                viewer.online = true;
              }
            }
            refreshConnections();
            await check("final", true);
          } finally {
            await env.close();
          }
        }),
        { numRuns: Number(process.env.ORACLE_RUNS ?? 12), ...(process.env.ORACLE_SEED ? { seed: Number(process.env.ORACLE_SEED), path: process.env.ORACLE_PATH, endOnFailure: true } : {}) },
      );
    },
    600_000,
  );
});
