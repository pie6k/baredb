// The README quickstart's route handler, built with `cacheComponents` on (see the CI "Next.js quickstart" step).
import { issuesSchema } from "@clientdb/fixtures";
import { clientdbHandler } from "@clientdb/server/next";
import { createEngine, createRules, definePermissions } from "@clientdb/server";

const { $, rules } = createRules(issuesSchema, { viewer: "user" });
const permissions = definePermissions([
  rules("user", { read: () => $.authenticated }),
  rules("team", { read: (team) => team.members.some((member) => member.userId.is($.viewer.id)) }),
  rules("teamMember", { read: (member) => member.team.canRead() }),
  rules("issue", { read: (issue) => issue.team.canRead() }),
  rules("comment", { read: (comment) => comment.issue.canRead() }),
]);
const engine = createEngine({ schema: issuesSchema, permissions, database: process.env.DATABASE_URL });

export const { GET, POST } = clientdbHandler(engine, {
  viewer: (request) => {
    // Test auth: the bearer token is the viewer id. Real apps read their auth library's session here.
    return request.headers.get("authorization")?.replace("Bearer ", "") ?? null;
  },
});
