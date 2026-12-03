// The README quickstart's route handler, built with `cacheComponents` on (see the CI "Next.js quickstart" step).
import { issuesSchema } from "@clientdb/fixtures";
import { clientdbHandler } from "@clientdb/server/next";
import { createEngine, defineModelRules, definePermissions } from "@clientdb/server";

const permissions = definePermissions(issuesSchema, [
  defineModelRules(issuesSchema, "user", { read: (_user, $) => $.authenticated }),
  defineModelRules(issuesSchema, "team", { read: (team, $) => team.members.some((member) => member.userId.is($.viewer.id)) }),
  defineModelRules(issuesSchema, "teamMember", { read: (member, $) => $.canRead(member.team) }),
  defineModelRules(issuesSchema, "issue", { read: (issue, $) => $.canRead(issue.team) }),
  defineModelRules(issuesSchema, "comment", { read: (comment, $) => $.canRead(comment.issue) }),
]);
const engine = createEngine({ schema: issuesSchema, permissions, database: process.env.DATABASE_URL });

export const { GET, POST } = clientdbHandler(engine, {
  session: (request) => {
    // Test auth: the bearer token is the viewer id. Real apps read their auth library's session here.
    const viewer = request.headers.get("authorization")?.replace("Bearer ", "");
    return viewer ? { viewer } : null;
  },
});
