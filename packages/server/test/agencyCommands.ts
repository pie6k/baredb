import type { ClientDb } from "@clientdb/client";
import { agencySchema, type AgencySchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { MemoryData, type ConnectedClient, type RowObject, type SyncEngine } from "@clientdb/server";
import type { World } from "./world";
import { toRowObject } from "@clientdb/core";

export const tenant = "prop";
export const MODELS = Object.keys(agencySchema.meta);

/** Every row currently in Postgres, loaded into the in-memory oracle. */
export async function loadOracle(engine: SyncEngine): Promise<MemoryData> {
  const data = new MemoryData();
  for (const model of MODELS) {
    const meta = agencySchema.meta[model as keyof typeof agencySchema.meta];
    const result = await engine.pool.query(`SELECT * FROM "m_${model}" WHERE tenant_id = $1`, [tenant]);
    for (const record of result.rows) data.put(model, Object.fromEntries(meta.fieldNames.map((f) => [f, record[f] ?? null])));
  }
  return data;
}

export type Command = (ctx: { engine: SyncEngine; world: World; data: MemoryData; pick: (n: number) => number }) => Promise<string | null>;

const choose = <T>(items: readonly T[], pick: (n: number) => number): T | undefined => (items.length ? items[pick(items.length)] : undefined);

/** Permission-relevant writes, applied as the system so every step changes visibility rather than failing checks. */
export const commands: Record<string, Command> = {
  memberRole: async ({ engine, data, pick }) => {
    const m = choose(data.all("member"), pick);
    if (!m) return null;
    const role = choose(["owner", "admin", "staff", "guest"] as const, pick)!;
    const orgId = role === "guest" ? (choose(data.all("clientOrg"), pick)?.id ?? null) : null;
    await engine.systemWrite([{ type: "update", model: "member", id: m.id as string, data: { role, orgId } }], { tenant });
    return `member ${m.name} → ${role}`;
  },
  memberStatus: async ({ engine, data, pick }) => {
    const m = choose(data.all("member"), pick);
    if (!m) return null;
    const status = m.status === "active" ? "suspended" : "active";
    await engine.systemWrite([{ type: "update", model: "member", id: m.id as string, data: { status } }], { tenant });
    return `member ${m.name} ${status}`;
  },
  addMembership: async ({ engine, data, pick }) => {
    const m = choose(data.all("member"), pick);
    const t = choose(data.all("team"), pick);
    if (!m || !t || data.all("teamMembership").some((x) => x.memberId === m.id && x.teamId === t.id)) return null;
    const role = choose(["lead", "member"] as const, pick)!;
    const id = generateId();
    await engine.systemWrite([{ type: "create", model: "teamMembership", id, data: { id, memberId: m.id, teamId: t.id, role } }], { tenant });
    return `${m.name} joins ${t.name} as ${role}`;
  },
  removeMembership: async ({ engine, data, pick }) => {
    const tm = choose(data.all("teamMembership"), pick);
    if (!tm) return null;
    await engine.systemWrite([{ type: "delete", model: "teamMembership", id: tm.id as string }], { tenant });
    return `membership ${tm.id} removed`;
  },
  membershipRole: async ({ engine, data, pick }) => {
    const tm = choose(data.all("teamMembership"), pick);
    if (!tm) return null;
    await engine.systemWrite([{ type: "update", model: "teamMembership", id: tm.id as string, data: { role: tm.role === "lead" ? "member" : "lead" } }], { tenant });
    return `membership ${tm.id} role flip`;
  },
  teamVisibility: async ({ engine, data, pick }) => {
    const t = choose(data.all("team"), pick);
    if (!t) return null;
    await engine.systemWrite([{ type: "update", model: "team", id: t.id as string, data: { visibility: t.visibility === "open" ? "private" : "open" } }], { tenant });
    return `team ${t.name} visibility flip`;
  },
  moveProject: async ({ engine, data, pick }) => {
    const p = choose(data.all("project"), pick);
    const t = choose(data.all("team"), pick);
    if (!p || !t) return null;
    await engine.systemWrite([{ type: "update", model: "project", id: p.id as string, data: { teamId: t.id } }], { tenant });
    return `project ${p.name} → team ${t.name}`;
  },
  publicLink: async ({ engine, data, pick }) => {
    const p = choose(data.all("project"), pick);
    if (!p) return null;
    await engine.systemWrite([{ type: "update", model: "project", id: p.id as string, data: { publicLink: !p.publicLink } }], { tenant });
    return `project ${p.name} publicLink flip`;
  },
  share: async ({ engine, data, pick }) => {
    const p = choose(data.all("project"), pick);
    const o = choose(data.all("clientOrg"), pick);
    if (!p || !o) return null;
    const existing = data.all("projectShare").find((s) => s.projectId === p.id && s.orgId === o.id);
    if (existing) await engine.systemWrite([{ type: "delete", model: "projectShare", id: existing.id as string }], { tenant });
    else {
      const id = generateId();
      await engine.systemWrite([{ type: "create", model: "projectShare", id, data: { id, projectId: p.id, orgId: o.id } }], { tenant });
    }
    return `share ${p.name}/${o.name} toggled`;
  },
  taskSensitivity: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    if (!task) return null;
    const sensitivity = choose(["normal", "restricted", "confidential"] as const, pick)!;
    await engine.systemWrite([{ type: "update", model: "task", id: task.id as string, data: { sensitivity, clientVisible: pick(2) === 0 } }], { tenant });
    return `task ${task.title} → ${sensitivity}`;
  },
  taskAssignee: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    if (!task) return null;
    const assignee = pick(3) === 0 ? null : (choose(data.all("member"), pick)?.id ?? null);
    await engine.systemWrite([{ type: "update", model: "task", id: task.id as string, data: { assigneeId: assignee } }], { tenant });
    return `task ${task.title} assignee change`;
  },
  moveTask: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    const p = choose(data.all("project"), pick);
    if (!task || !p) return null;
    await engine.systemWrite([{ type: "update", model: "task", id: task.id as string, data: { projectId: p.id } }], { tenant });
    return `task ${task.title} → project ${p.name}`;
  },
  watcher: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    const m = choose(data.all("member"), pick);
    if (!task || !m) return null;
    const existing = data.all("taskWatcher").find((w) => w.taskId === task.id && w.memberId === m.id);
    if (existing) await engine.systemWrite([{ type: "delete", model: "taskWatcher", id: existing.id as string }], { tenant });
    else {
      const id = generateId();
      await engine.systemWrite([{ type: "create", model: "taskWatcher", id, data: { id, taskId: task.id, memberId: m.id } }], { tenant });
    }
    return `watcher ${m.name}/${task.title} toggled`;
  },
  commentInternal: async ({ engine, data, pick }) => {
    const c = choose(data.all("comment"), pick);
    if (!c) return null;
    await engine.systemWrite([{ type: "update", model: "comment", id: c.id as string, data: { internal: !c.internal } }], { tenant });
    return `comment ${c.id} internal flip`;
  },
  addComment: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    const m = choose(data.all("member"), pick);
    if (!task || !m) return null;
    const id = generateId();
    await engine.systemWrite([{ type: "create", model: "comment", id, data: { id, taskId: task.id, authorId: m.id, body: "new", internal: pick(2) === 0 } }], { tenant });
    return `comment on ${task.title}`;
  },
  deleteTask: async ({ engine, data, pick }) => {
    const task = choose(data.all("task"), pick);
    if (!task) return null;
    await engine.systemWrite([{ type: "delete", model: "task", id: task.id as string }], { tenant });
    return `task ${task.title} deleted`;
  },
};

export const commandNames = Object.keys(commands);

/** The models a model reads through (its foreign keys, transitively). */
export function ancestors(model: string): Set<string> {
  const out = new Set<string>();
  const visit = (name: string) => {
    for (const relation of Object.values(agencySchema.meta[name as keyof typeof agencySchema.meta].forward)) {
      if (out.has(relation.target)) continue;
      out.add(relation.target);
      visit(relation.target);
    }
  };
  visit(model);
  return out;
}


export interface Viewer {
  readonly id: string | null;
  readonly client: ConnectedClient<AgencySchema>;
  online: boolean;
}

export function localRows(db: ClientDb<AgencySchema>, model: string): Map<string, RowObject> {
  const store = db.$view.replica.tables[model]!;
  const out = new Map<string, RowObject>();
  for (const row of store.rows.values()) if (row.visible) out.set(row.id, toRowObject(store.meta, row.data));
  return out;
}

export async function loadPartials(db: ClientDb<AgencySchema>) {
  for (const task of db.task.includeArchived().all) await task.comments.preload();
  for (const comment of db.comment.includeArchived().all) await comment.attachments.preload();
}

