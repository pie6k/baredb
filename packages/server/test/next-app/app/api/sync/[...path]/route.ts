// The README quickstart's route handler, built with `cacheComponents` on (see the CI "Next.js quickstart" step).
import pg from "pg";
import { issuesSchema } from "@baredb/fixtures";
import { baredbHandler } from "@baredb/server/next";
import { createEngine, createRules, definePermissions } from "@baredb/server";

const { $, rules } = createRules(issuesSchema, { viewer: "user" });
const permissions = definePermissions([
  rules("user", { read: () => $.authenticated }),
  rules("team", { read: (team) => team.members.some((member) => member.userId.is($.viewer.id)) }),
  rules("teamMember", { read: (member) => member.team.canRead() }),
  rules("issue", { read: (issue) => issue.team.canRead() }),
  rules("comment", { read: (comment) => comment.issue.canRead() }),
]);
const engine = createEngine({ schema: issuesSchema, permissions, pool: new pg.Pool({ connectionString: process.env.DATABASE_URL }) });

export const { GET, POST } = baredbHandler(engine, {
  viewer: (request) => {
    // Test auth: the bearer token is the viewer id. Real apps read their auth library's session here.
    return request.headers.get("authorization")?.replace("Bearer ", "") ?? null;
  },
});
