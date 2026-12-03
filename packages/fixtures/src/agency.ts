import { createSchema, model, t } from "@clientdb/schema";

/**
 * The agency workspace validation domain (design doc §3.13): private teams, team leads, sensitivity
 * levels, client-org guests, watchers, internal comments, salary-sensitive rates, suspension, public links.
 */
export const member = model(
  {
    name: t.string(),
    role: t.enum(["owner", "admin", "staff", "guest"]),
    status: t.enum(["active", "suspended"]).default("active"),
    org: t.belongsTo("clientOrg", { inverse: "guests" }).nullable(),
  },
  { load: "eager" },
);

export const memberPrivate = model(
  {
    member: t.belongsTo("member", { inverse: "private", onDelete: "cascade" }),
    email: t.string(),
  },
  { load: "eager" },
);

export const clientOrg = model({ name: t.string() }, { load: "eager" });

export const team = model(
  {
    name: t.string(),
    visibility: t.enum(["open", "private"]).default("open"),
  },
  { load: "eager" },
);

export const teamMembership = model(
  {
    team: t.belongsTo("team", { inverse: "memberships", onDelete: "cascade" }),
    member: t.belongsTo("member", { inverse: "teamMemberships", onDelete: "cascade" }),
    role: t.enum(["lead", "member"]).default("member"),
  },
  { load: "eager" },
);

export const project = model(
  {
    team: t.belongsTo("team", { inverse: "projects" }),
    name: t.string(),
    publicLink: t.boolean().default(false),
  },
  { load: "eager", archivable: true },
);

export const projectShare = model(
  {
    project: t.belongsTo("project", { inverse: "shares", onDelete: "cascade" }),
    org: t.belongsTo("clientOrg", { inverse: "shares", onDelete: "cascade" }),
  },
  { load: "eager" },
);

export const task = model(
  {
    project: t.belongsTo("project", { inverse: "tasks", onDelete: "cascade" }),
    title: t.string(),
    sensitivity: t.enum(["normal", "restricted", "confidential"]).default("normal"),
    clientVisible: t.boolean().default(false),
    assignee: t.belongsTo("member", { inverse: "assignedTasks" }).nullable(),
    updatedAt: t.timestamp().updatedAt(),
  },
  { load: "eager", archivable: true, indexes: [["projectId", "updatedAt"]] },
);

export const taskWatcher = model(
  {
    task: t.belongsTo("task", { inverse: "watchers", onDelete: "cascade" }),
    member: t.belongsTo("member", { inverse: "watching", onDelete: "cascade" }),
  },
  { load: "eager" },
);

export const comment = model({
  task: t.belongsTo("task", { inverse: "comments", onDelete: "cascade" }),
  author: t.belongsTo("member", { inverse: "comments" }),
  body: t.string(),
  internal: t.boolean().default(false),
});

export const attachment = model({
  comment: t.belongsTo("comment", { inverse: "attachments", onDelete: "cascade" }),
  url: t.string(),
});

export const timeEntry = model(
  {
    task: t.belongsTo("task", { inverse: "timeEntries", onDelete: "cascade" }),
    member: t.belongsTo("member", { inverse: "timeEntries" }),
    minutes: t.number(),
  },
  { load: "eager" },
);

export const timeRate = model(
  {
    timeEntry: t.belongsTo("timeEntry", { inverse: "rate", onDelete: "cascade" }),
    rate: t.number(),
  },
  { load: "eager" },
);

export const agencySchema = createSchema(
  { member, memberPrivate, clientOrg, team, teamMembership, project, projectShare, task, taskWatcher, comment, attachment, timeEntry, timeRate },
  { viewer: "member" },
);

export type AgencySchema = typeof agencySchema;
