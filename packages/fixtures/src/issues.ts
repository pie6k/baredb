import { createSchema, declareClaim, model, t } from "@clientdb/schema";

/** The small users/teams/issues example from the design doc (§3.1, §3.5). */
export const user = model({ name: t.string() }, { load: "eager" });
export const team = model({ name: t.string() }, { load: "eager" });
export const teamMember = model(
  {
    user: t.belongsTo("user", { inverse: "memberships" }),
    team: t.belongsTo("team", { inverse: "members" }),
    role: t.enum(["member", "admin"]).default("member"),
  },
  { load: "eager" },
);
export const issue = model(
  {
    team: t.belongsTo("team", { inverse: "issues" }),
    title: t.string(),
    hidden: t.boolean().default(false),
    assignee: t.belongsTo("user", { inverse: "assignedIssues" }).nullable(),
    updatedAt: t.timestamp().defaultNow(),
  },
  { load: "eager", archivable: true, indexes: [["teamId", "updatedAt"]] },
);
export const comment = model({
  issue: t.belongsTo("issue", { inverse: "comments", onDelete: "cascade" }),
  body: t.string(),
});

export const issuesModels = { user, team, teamMember, issue, comment };

export const issuesSchema = createSchema(issuesModels);

/** A yes-or-no claim, and the team a session is about. */
export const staffClaim = declareClaim("staff");
export const currentTeamClaim = declareClaim("currentTeam").uuid();

export type IssuesSchema = typeof issuesSchema;
