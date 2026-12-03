import { afterEach, describe, expect, it } from "vitest";
import type { Operation } from "@clientdb/core";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { createSession, defineModelRules, definePermissions, defineRule, type WriteRejectedEvent } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ name: t.string() }, { load: "eager" });
const team = model(
  {
    name: t.string(),
    slug: t.string(),
    createdBy: t.belongsTo("user", { inverse: "createdTeams" }),
    watermark: t.boolean().default(false),
    exportFormat: t.enum(["mp4", "gif"]).default("mp4"),
    locked: t.boolean().default(false),
    invoiceNumber: t.number().generated(),
    updatedAt: t.timestamp().updatedAt(),
  },
  { load: "eager" },
);
const teamMember = model(
  {
    team: t.belongsTo("team", { inverse: "members", onDelete: "cascade" }),
    user: t.belongsTo("user", { inverse: "memberships" }),
    role: t.enum(["owner", "admin", "member"]).default("member"),
  },
  { load: "eager" },
);
const teamSchema = createSchema({ user, team, teamMember });

const isTeamMember = defineRule(teamSchema, "team", (row, $) => {
  return row.members.some((member) => {
    return member.userId.is($.viewer.id);
  });
});

const isTeamAdmin = defineRule(teamSchema, "team", (row, $) => {
  return row.members.some((member) => {
    return $.and(member.userId.is($.viewer.id), member.role.in(["owner", "admin"]));
  });
});

const teamPermissions = definePermissions(teamSchema, [
  defineModelRules(teamSchema, "user", { read: (_row, $) => $.authenticated }),
  defineModelRules(teamSchema, "team", {
    read: (row) => {
      return isTeamMember(row);
    },
    update: [
      {
        when: (row) => {
          return isTeamMember(row);
        },
        fields: ["watermark", "exportFormat"],
      },
      {
        when: (row) => {
          return isTeamAdmin(row);
        },
        fields: ["name", "slug"],
      },
      {
        when: (row, $) => {
          return $.anyOf({ creator: row.createdById.is($.viewer.id), unlocked: row.locked.is(false) });
        },
        fields: ["locked"],
      },
    ],
  }),
  defineModelRules(teamSchema, "teamMember", {
    read: (member, $) => {
      return $.canRead(member.team);
    },
    update: {
      when: (member) => {
        return isTeamAdmin(member.team);
      },
      fields: ["role"],
    },
  }),
]);

const tenant = "acme";

describePg("update groups", () => {
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await close?.();
    close = null;
  });

  async function boot() {
    const rejections: WriteRejectedEvent[] = [];
    const environment = await freshEngine(teamSchema, teamPermissions, { hooks: { onWriteRejected: (event) => void rejections.push(event) } });
    close = environment.close;
    const ids = { owner: generateId(), member: generateId(), team: generateId(), ownerMembership: generateId(), memberMembership: generateId() };
    await environment.engine.systemWrite(
      [
        { type: "create", model: "user", id: ids.owner, data: { id: ids.owner, name: "Olga" } },
        { type: "create", model: "user", id: ids.member, data: { id: ids.member, name: "Max" } },
        { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "Framecast", slug: "framecast", createdById: ids.owner } },
        { type: "create", model: "teamMember", id: ids.ownerMembership, data: { id: ids.ownerMembership, teamId: ids.team, userId: ids.owner, role: "owner" } },
        { type: "create", model: "teamMember", id: ids.memberMembership, data: { id: ids.memberMembership, teamId: ids.team, userId: ids.member, role: "member" } },
      ],
      { tenant },
    );
    const write = (viewer: string, operations: Operation[]) => {
      return environment.engine.mutate({ session: createSession(viewer, { tenant }), clientId: "client" }, { clientId: "client", clientTransactionId: generateId(), operations });
    };
    const updateTeam = (viewer: string, data: Record<string, unknown>) => {
      return write(viewer, [{ type: "update", model: "team", id: ids.team, data }]);
    };
    const teamRow = async () => {
      return (await environment.pool.query(`SELECT * FROM m_team WHERE id = $1`, [ids.team])).rows[0];
    };
    return { ids, write, updateTeam, teamRow, rejections };
  }

  it("lets a field change when a group listing it holds", async () => {
    const { ids, updateTeam, teamRow } = await boot();
    expect(await updateTeam(ids.member, { watermark: true, exportFormat: "gif" })).toEqual({ ok: true });
    expect(await updateTeam(ids.owner, { name: "Framecast Pro", watermark: false })).toEqual({ ok: true });
    expect(await teamRow()).toMatchObject({ name: "Framecast Pro", watermark: false, exportFormat: "gif" });
  });

  it("refuses a field no group lists, naming it", async () => {
    const { ids, updateTeam, rejections } = await boot();
    const result = await updateTeam(ids.owner, { createdById: ids.member });
    expect(result).toMatchObject({ ok: false, rejection: { code: "Forbidden", message: "team.update createdById (not in any update group)" } });
    expect(rejections).toMatchObject([{ model: "team", operation: "update", failedBranches: [] }]);
  });

  it("refuses a change mixing an allowed field with a refused one, naming only the refused field, and changes nothing", async () => {
    const { ids, updateTeam, teamRow } = await boot();
    const result = await updateTeam(ids.member, { watermark: true, name: "Mine now" });
    expect(result).toMatchObject({ ok: false, rejection: { code: "Forbidden", message: "team.update name (no group allows it)" } });
    expect(await teamRow()).toMatchObject({ name: "Framecast", watermark: false });
    const both = await updateTeam(ids.member, { name: "Mine now", slug: "mine" });
    expect(both).toMatchObject({ ok: false, rejection: { message: "team.update name, slug (no group allows them)" } });
  });

  it("checks a group's condition before and after the change", async () => {
    const { ids, write, updateTeam } = await boot();
    // `unlocked` holds before the member locks the team, not after.
    expect(await updateTeam(ids.member, { locked: true })).toMatchObject({ ok: false, rejection: { code: "Forbidden" } });
    expect(await updateTeam(ids.owner, { locked: true })).toEqual({ ok: true });
    // Nor before the member unlocks it again.
    expect(await updateTeam(ids.member, { locked: false })).toMatchObject({ ok: false, rejection: { code: "Forbidden" } });
    expect(await write(ids.owner, [{ type: "update", model: "teamMember", id: ids.memberMembership, data: { role: "admin" } }])).toEqual({ ok: true });
    // A plain member may not promote themselves: before the change they are no admin.
    await write(ids.owner, [{ type: "update", model: "teamMember", id: ids.memberMembership, data: { role: "member" } }]);
    const promoteSelf = await write(ids.member, [{ type: "update", model: "teamMember", id: ids.memberMembership, data: { role: "owner" } }]);
    expect(promoteSelf).toMatchObject({ ok: false, rejection: { message: "teamMember.update role (no group allows it)" } });
  });

  it("names the $.anyOf branches of the groups that failed, in the message and in failedBranches", async () => {
    const { ids, updateTeam, rejections } = await boot();
    // `unlocked` holds before locking but not after; the member isn't the creator.
    const lock = await updateTeam(ids.member, { locked: true });
    expect(lock).toMatchObject({ ok: false, rejection: { code: "Forbidden", message: "team.update locked (creator: no, unlocked: no)" } });
    expect(rejections.at(-1)).toMatchObject({ model: "team", operation: "update", failedBranches: ["creator", "unlocked"] });
    expect(await updateTeam(ids.owner, { locked: true })).toEqual({ ok: true });
  });

  it("stamps updatedAt fields without listing them, and refuses generated fields as before", async () => {
    const { ids, updateTeam, teamRow } = await boot();
    const before = Number((await teamRow()).updatedAt);
    expect(await updateTeam(ids.member, { watermark: true, updatedAt: before + 1000 })).toEqual({ ok: true });
    expect(Number((await teamRow()).updatedAt)).toBe(before + 1000);
    const generated = await updateTeam(ids.owner, { invoiceNumber: 7 });
    expect(generated).toMatchObject({ ok: false, rejection: { code: "Validation" } });
  });

  it("refuses updates of a model without update rules", async () => {
    const { ids, write } = await boot();
    const result = await write(ids.owner, [{ type: "update", model: "user", id: ids.owner, data: { name: "Olga B." } }]);
    expect(result).toMatchObject({ ok: false, rejection: { code: "Forbidden", message: "update is not allowed on user" } });
  });
});

describe("update groups in definePermissions", () => {
  const define = (update: unknown) => {
    return () => definePermissions(teamSchema, [defineModelRules(teamSchema, "team", { read: (row) => isTeamMember(row), update: update as never })], { strict: false });
  };

  it("accepts one group or a list of groups", () => {
    const one = define({ when: (row: never) => isTeamMember(row), fields: ["name"] })();
    expect(one.updateGroups("team").map((group) => group.fields)).toEqual([["name"]]);
    const two = define([
      { when: (row: never) => isTeamMember(row), fields: ["watermark"] },
      { when: (row: never) => isTeamAdmin(row), fields: ["name", "slug"] },
    ])();
    expect(two.updateGroups("team").map((group) => group.fields)).toEqual([["watermark"], ["name", "slug"]]);
    expect(two.updateGroups("user")).toEqual([]);
  });

  it("refuses groups without fields, unknown fields, the id and generated fields", () => {
    const when = (row: never) => isTeamMember(row);
    expect(define([])).toThrow(/give at least one group/);
    expect(define({ when })).toThrow(/list the fields the group may change/);
    expect(define({ when, fields: [] })).toThrow(/list the fields the group may change/);
    expect(define([{ when, fields: ["name"] }, { when, fields: ["nope"] }])).toThrow(/group 2: unknown field "nope"/);
    expect(define({ when, fields: ["id"] })).toThrow(/"id" identifies the row/);
    expect(define({ when, fields: ["invoiceNumber"] })).toThrow(/"invoiceNumber" is generated by the database/);
  });

  it("types fields against the model's writable fields", () => {
    defineModelRules(teamSchema, "team", {
      update: [
        // @ts-expect-error: not a field of team
        { when: (row) => isTeamMember(row), fields: ["nope"] },
        // @ts-expect-error: the id can't change
        { when: (row) => isTeamMember(row), fields: ["id"] },
        // @ts-expect-error: generated by the database
        { when: (row) => isTeamMember(row), fields: ["invoiceNumber"] },
      ],
    });
    defineModelRules(teamSchema, "team", {
      // @ts-expect-error: the per-field object form is gone
      update: { when: (row) => isTeamMember(row), fields: { name: true } },
    });
  });
});
