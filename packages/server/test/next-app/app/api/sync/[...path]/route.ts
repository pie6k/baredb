// The README quickstart's route handler, built with `cacheComponents` on (see the CI "Next.js quickstart" step).
import pg from "pg";
import { issuesSchema } from "@clientdb/fixtures";
import { clientdbHandler } from "@clientdb/server/next";
import { createEngine, definePermissions } from "@clientdb/server";

const permissions = definePermissions(issuesSchema, { viewer: "user" }, ({ viewer, authenticated }) => ({
  user: { read: () => authenticated },
  team: { read: (t) => t.members.some((m) => m.userId.is(viewer.id)) },
  teamMember: { read: (m) => m.team.canRead() },
  issue: { read: (i) => i.team.canRead() },
}));
const engine = createEngine({ schema: issuesSchema, permissions, pool: new pg.Pool({ connectionString: process.env.DATABASE_URL }) });

export const { GET, POST } = clientdbHandler(engine, {
  auth: (request) => {
    const viewerId = request.headers.get("authorization")?.replace("Bearer ", "");
    return viewerId ? { tenantId: "default", viewerId } : null;
  },
});
