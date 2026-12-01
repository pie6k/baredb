/** Code shown on the landing page. Each one compiles against the real API (see the docs pages they link to). */
export const SNIPPETS = {
  heroPermissions: {
    title: "sync/permissions.ts",
    lang: "ts",
    code: `
definePermissions(schema, { viewer: "user" }, (h) => {
  const { viewer, and, or, not, named } = h;
  const memberOf = (t) => named("team.member",
    t.members.some((m) => m.userId.is(viewer.id)));
  const adminOf = (t) => named("team.admin",
    t.members.some((m) => and(m.userId.is(viewer.id), m.role.is("admin"))));

  return {
    issue: {
      // Hidden issues are for admins only.
      read: (i) => or(
        and(not(i.hidden), memberOf(i.team)),
        and(i.hidden, adminOf(i.team)),
      ),
      update: { when: (i) => memberOf(i.team) },
    },
    comment: { read: (c) => c.issue.canRead() },
  };
});`,
  },
  heroComponent: {
    title: "app/issues.tsx",
    lang: "tsx",
    code: `
const issues = useLive(
  () => db.issue.where({ teamId }).orderBy("updatedAt", "desc").all,
  [teamId],
);

// Optimistic, undoable, confirmed by the server.
issue.update({ title: "Ship v2 sync" });`,
  },
  permissions: {
    title: "sync/permissions.ts",
    lang: "ts",
    code: `
export const permissions = definePermissions(schema, { viewer: "user" }, (h) => {
  const { viewer, and, or, not, named } = h;
  const memberOf = (t: RowRef<Schema, "team">) =>
    named("team.member", t.members.some((m) => m.userId.is(viewer.id)));
  const adminOf = (t: RowRef<Schema, "team">) =>
    named("team.admin", t.members.some((m) => and(m.userId.is(viewer.id), m.role.is("admin"))));

  return {
    team: { read: (t) => memberOf(t) },
    issue: {
      // Hidden issues are for admins. Promote, demote or hide: clients get exact deltas.
      read: (i) => or(and(not(i.hidden), memberOf(i.team)), and(i.hidden, adminOf(i.team))),
      update: { when: (i) => memberOf(i.team), fields: { title: true, hidden: (i) => adminOf(i.team) } },
    },
    comment: { read: (c) => c.issue.canRead() },
  };
});`,
  },
  component: {
    title: "app/issues.tsx",
    lang: "tsx",
    code: `
function Issues({ teamId }: { teamId: string }) {
  const issues = useLive(() => db.issue.where({ teamId }).orderBy("updatedAt", "desc").limit(50).all, [teamId]);
  return issues.map((issue) => <IssueRow key={issue.id} issue={issue} />);
}

// live() re-renders a row when anything it reads changes: title, assignee, comment count.
const IssueRow = live(({ issue }: { issue: Issue }) => (
  <li onDoubleClick={() => issue.update({ title: prompt("Title") ?? issue.title })}>  {/* optimistic */}
    {issue.title} · {issue.assignee?.name} · {issue.comments.count}
  </li>
));`,
  },
  prismaSchema: {
    title: "prisma/schema.prisma",
    lang: "prisma",
    code: `
generator clientdb {
  provider = "clientdb-prisma"
  output   = "../src/generated/clientdb"
}

model Issue {
  id       String  @id @default(uuid(7)) @db.Uuid
  teamId   String  @db.Uuid
  team     Team    @relation(fields: [teamId], references: [id])
  title    String
  hidden   Boolean @default(false)
  comments Comment[]
}`,
  },
  schema: {
    title: "sync/schema.ts",
    lang: "ts",
    code: `
import { fromPrisma } from "@clientdb/prisma";
import { datamodel } from "../generated/clientdb";

// Fields, nullability, defaults and relations all come from schema.prisma.
export const schema = fromPrisma(datamodel, {
  exclude: ["Session", "Account"],    // never synced
  omit: { User: ["passwordHash"] },    // never leaves the server
  owned: ["Comment.issue"],            // deleted with its issue
  load: { Team: "eager:critical", Comment: { partial: ["issueId"] } },
});`,
  },
  route: {
    title: "app/api/sync/[...path]/route.ts",
    lang: "ts",
    code: `
import { clientdbHandler } from "@clientdb/server/next";
import { engine } from "@/sync/engine";

// Bootstrap, pull, push and partial loads. No WebSocket server, no background worker,
// no route segment config.
export const { GET, POST } = clientdbHandler(engine, {
  auth: async (request) => {
    const session = await getSession(request);
    return session ? { tenantId: "default", viewerId: session.userId } : null;
  },
});`,
  },
  client: {
    title: "sync/client.ts",
    lang: "ts",
    code: `
import { createSyncClient, indexedDbStorage } from "@clientdb/client";

export const sync = createSyncClient({
  schema,
  viewerId: user.id,                                // url defaults to "/api/sync"
  realtime: false,                                  // socket-free: pull on load, focus and after writes
  storage: indexedDbStorage({ name: \`clientdb:\${user.id}\`, schema }),
  multiTab: { name: \`clientdb:\${user.id}\` },        // one leader tab owns the connection
});

await sync.ready("critical");                       // from IndexedDB, or the network on first load
const db = sync.db;`,
  },
  swift: {
    title: "IssuesView.swift",
    lang: "swift",
    code: `
struct IssuesView: View {
  @Live(.where(\\.hidden == false).sorted(by: \\.updatedAt, .descending)) var issues: [Issue]

  var body: some View {
    List(issues) { issue in
      TextField("Title", text: Binding(get: { issue.title },
                                       set: { title in try? issue.update { $0.title = title } }))
    }
  }
}`,
  },
  react: {
    title: "Issues.tsx",
    lang: "tsx",
    code: `
const Issues = observer(function Issues() {     // or live() with the built-in signals
  const issues = db.issue.where({ hidden: false }).orderBy("updatedAt", "desc").all;

  return issues.map((issue) => (
    <input key={issue.id} value={issue.title}
      onChange={(e) => issue.update({ title: e.target.value })} />
  ));
});`,
  },
} as const;

export type SnippetName = keyof typeof SNIPPETS;
export type HighlightedSnippets = Record<SnippetName, { html: string; title: string; lang: string }>;
