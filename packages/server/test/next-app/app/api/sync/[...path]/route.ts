// The README quickstart's route handler, built with `cacheComponents` on (see the CI "Next.js quickstart" step).
import pg from "pg";
import { issuesSchema } from "@baredb/fixtures";
import { baredbHandler } from "@baredb/server/next";
import { createEngine, createRules, definePermissions } from "@baredb/server";

const { $, rules } = createRules(issuesSchema, { viewer: "user" });
const permissions = definePermissions(issuesSchema, [
  rules("user", { read: () => $.authenticated }),
  rules("team", { read: (team) => team.members.some((member) => member.userId.is($.viewer.id)) }),
  rules("teamMember", { read: (member) => member.team.canRead() }),
  rules("issue", { read: (issue) => issue.team.canRead() }),
]);
const engine = createEngine({ schema: issuesSchema, permissions, pool: new pg.Pool({ connectionString: process.env.DATABASE_URL }) });

export const { GET, POST } = baredbHandler(engine, {
  auth: (request) => {
    const viewerId = request.headers.get("authorization")?.replace("Bearer ", "");
    return viewerId ? { tenantId: "default", viewerId } : null;
  },
});
