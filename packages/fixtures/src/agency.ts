import { model, schema, t } from "@clientdb/schema";

/**
 * The agency workspace validation domain (design doc §3.13): private teams, team leads, sensitivity
 * levels, client-org guests, watchers, internal comments, salary-sensitive rates, suspension, public links.
 */
export const member = model("member", {
  id: t.id(),
  name: t.string(),
  role: t.enum(["owner", "admin", "staff", "guest"]),
  status: t.enum(["active", "suspended"]).default("active"),
  orgId: t.uuid().nullable(),
}, { load: "eager:critical" });

export const memberPrivate = model("memberPrivate", {
  id: t.id(),
  memberId: t.uuid(),
  email: t.string(),
});

export const clientOrg = model("clientOrg", { id: t.id(), name: t.string() }, { load: "eager:critical" });

export const team = model("team", {
  id: t.id(),
  name: t.string(),
  visibility: t.enum(["open", "private"]).default("open"),
}, { load: "eager:critical" });

export const teamMembership = model("teamMembership", {
  id: t.id(),
  teamId: t.uuid(),
  memberId: t.uuid(),
  role: t.enum(["lead", "member"]).default("member"),
});

export const project = model("project", {
  id: t.id(),
  teamId: t.uuid(),
  name: t.string(),
  publicLink: t.boolean().default(false),
}, { archivable: { retain: "forever" } });

export const projectShare = model("projectShare", { id: t.id(), projectId: t.uuid(), orgId: t.uuid() });

export const task = model("task", {
  id: t.id(),
  projectId: t.uuid(),
  title: t.string(),
  sensitivity: t.enum(["normal", "restricted", "confidential"]).default("normal"),
  clientVisible: t.boolean().default(false),
  assigneeId: t.uuid().nullable(),
  updatedAt: t.timestamp().default(() => Date.now()),
}, { archivable: { retain: "forever" }, indexes: [["projectId", "updatedAt"]] });

export const taskWatcher = model("taskWatcher", { id: t.id(), taskId: t.uuid(), memberId: t.uuid() });

export const comment = model("comment", {
  id: t.id(),
  taskId: t.uuid(),
  authorId: t.uuid(),
  body: t.string(),
  internal: t.boolean().default(false),
}, { load: { partial: ["taskId"] } });

export const attachment = model("attachment", { id: t.id(), commentId: t.uuid(), url: t.string() }, { load: { partial: ["commentId"] } });

export const timeEntry = model("timeEntry", { id: t.id(), taskId: t.uuid(), memberId: t.uuid(), minutes: t.number() });

export const timeRate = model("timeRate", { id: t.id(), timeEntryId: t.uuid(), rate: t.number() });

export const agencySchema = schema(
  { member, memberPrivate, clientOrg, team, teamMembership, project, projectShare, task, taskWatcher, comment, attachment, timeEntry, timeRate },
  (r) => [
    r.belongsTo(member, "orgId", clientOrg, { as: "org", inverse: "guests" }),
    r.belongsTo(memberPrivate, "memberId", member, { as: "member", inverse: "private", owned: true }),
    r.belongsTo(teamMembership, "teamId", team, { as: "team", inverse: "memberships", owned: true }),
    r.belongsTo(teamMembership, "memberId", member, { as: "member", inverse: "teamMemberships", onDelete: "cascade" }),
    r.belongsTo(project, "teamId", team, { as: "team", inverse: "projects" }),
    r.belongsTo(projectShare, "projectId", project, { as: "project", inverse: "shares", owned: true }),
    r.belongsTo(projectShare, "orgId", clientOrg, { as: "org", inverse: "shares", onDelete: "cascade" }),
    r.belongsTo(task, "projectId", project, { as: "project", inverse: "tasks", owned: true }),
    r.belongsTo(task, "assigneeId", member, { as: "assignee", inverse: "assignedTasks" }),
    r.belongsTo(taskWatcher, "taskId", task, { as: "task", inverse: "watchers", owned: true }),
    r.belongsTo(taskWatcher, "memberId", member, { as: "member", inverse: "watching", onDelete: "cascade" }),
    r.belongsTo(comment, "taskId", task, { as: "task", inverse: "comments", owned: true }),
    r.belongsTo(comment, "authorId", member, { as: "author", inverse: "comments" }),
    r.belongsTo(attachment, "commentId", comment, { as: "comment", inverse: "attachments", owned: true }),
    r.belongsTo(timeEntry, "taskId", task, { as: "task", inverse: "timeEntries", owned: true }),
    r.belongsTo(timeEntry, "memberId", member, { as: "member", inverse: "timeEntries" }),
    r.belongsTo(timeRate, "timeEntryId", timeEntry, { as: "timeEntry", inverse: "rate", owned: { inheritAccess: false } }),
  ],
);

export type AgencySchema = typeof agencySchema;
