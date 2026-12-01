/** Code shown on the landing page. The clientdb snippets use the real API (see the docs pages they link to). */
export const SNIPPETS = {
  beforeServer: {
    title: "app/api/issues/route.ts  (+ [id]/route.ts, comments, members…)",
    lang: "ts",
    code: `
export async function GET(request: Request) {
  const user = await requireUser(request);
  const issues = await prisma.issue.findMany({
    where: {
      team: { members: { some: { userId: user.id } } },
      OR: [{ hidden: false }, { team: { members: { some: { userId: user.id, role: "admin" } } } }],
    },
    orderBy: { updatedAt: "desc" },
  });
  return Response.json(issues);
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser(request);
  const { id } = await params;
  const issue = await prisma.issue.findUnique({ where: { id }, include: { team: { include: { members: true } } } });
  const member = issue?.team.members.find((m) => m.userId === user.id);
  if (!member) return new Response("Forbidden", { status: 403 });
  const data = await request.json();
  if ("hidden" in data && member.role !== "admin") return new Response("Forbidden", { status: 403 });
  return Response.json(await prisma.issue.update({ where: { id }, data }));
}

// …and POST, DELETE, the same again for comments and members,
// plus polling or a WebSocket so other tabs see changes.`,
  },
  afterServer: {
    title: "sync/permissions.ts  (the whole backend)",
    lang: "ts",
    code: `
export const permissions = definePermissions(schema, { viewer: "user" }, ({ viewer, and, or, not }) => {
  const isMember = (team: RowRef<Schema, "team">) => team.members.some((m) => m.userId.is(viewer.id));
  const isAdmin = (team: RowRef<Schema, "team">) =>
    team.members.some((m) => and(m.userId.is(viewer.id), m.role.is("admin")));

  return {
    team: { read: (t) => isMember(t) },
    issue: {
      read: (i) => or(and(not(i.hidden), isMember(i.team)), and(i.hidden, isAdmin(i.team))),
      update: { when: (i) => isMember(i.team), fields: { title: true, hidden: (i) => isAdmin(i.team) } },
    },
    comment: { read: (c) => c.issue.canRead() },
  };
});`,
  },
  afterRoute: {
    title: "app/api/sync/[...path]/route.ts",
    lang: "ts",
    code: `
export const { GET, POST } = clientdbHandler(engine, {
  auth: async (request) => {
    const session = await getSession(request);
    return session ? { tenantId: "default", viewerId: session.userId } : null;
  },
});`,
  },
  beforeClient: {
    title: "Issues.tsx",
    lang: "tsx",
    code: `
function Issues({ teamId }: { teamId: string }) {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ["issues", teamId],
    queryFn: () => fetch(\`/api/issues?team=\${teamId}\`).then((r) => r.json()),
    refetchInterval: 5000, // so teammates' changes show up eventually
  });
  const rename = useMutation({
    mutationFn: ({ id, title }) => fetch(\`/api/issues/\${id}\`, { method: "PATCH", body: JSON.stringify({ title }) }),
    onMutate: async ({ id, title }) => {
      await queryClient.cancelQueries({ queryKey: ["issues", teamId] });
      const previous = queryClient.getQueryData(["issues", teamId]);
      queryClient.setQueryData(["issues", teamId], (old) => old.map((i) => (i.id === id ? { ...i, title } : i)));
      return { previous };
    },
    onError: (_error, _vars, context) => queryClient.setQueryData(["issues", teamId], context.previous),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["issues"] }),
  });

  if (isLoading) return <Spinner />;
  return data.map((issue) => (
    <IssueRow key={issue.id} issue={issue} onRename={(title) => rename.mutate({ id: issue.id, title })} />
  ));
}`,
  },
  afterClient: {
    title: "Issues.tsx",
    lang: "tsx",
    code: `
function Issues({ teamId }: { teamId: string }) {
  const issues = useLive(() => db.issue.where({ teamId }).orderBy("updatedAt", "desc").all, [teamId]);
  return issues.map((issue) => <IssueRow key={issue.id} issue={issue} />);
}

const IssueRow = live(({ issue }: { issue: Issue }) => (
  <input value={issue.title} onChange={(e) => issue.update({ title: e.target.value })} />
));`,
  },
  setupPrisma: {
    title: "prisma/schema.prisma",
    lang: "prisma",
    code: `
generator clientdb {
  provider = "clientdb-prisma"
  output   = "../src/generated/clientdb"
}`,
  },
  setupSchema: {
    title: "sync/schema.ts",
    lang: "ts",
    code: `
// Your models, fields and relations come from schema.prisma.
export const schema = fromPrisma(datamodel, {
  exclude: ["Session", "Account"],   // never sent to browsers
  omit: { User: ["passwordHash"] },   // columns that stay on the server
});`,
  },
  setupPermissions: {
    title: "sync/permissions.ts",
    lang: "ts",
    code: `
export const permissions = definePermissions(schema, { viewer: "user" }, ({ viewer }) => ({
  project: { read: (p) => p.ownerId.is(viewer.id), update: { when: (p) => p.ownerId.is(viewer.id) } },
  task: { read: (t) => t.project.canRead(), create: { when: (t) => t.project.canRead() } },
}));`,
  },
  setupRoute: {
    title: "app/api/sync/[...path]/route.ts",
    lang: "ts",
    code: `
const engine = createEngine({ schema, permissions, pool, tables: prismaTables(datamodel, schema) });

export const { GET, POST } = clientdbHandler(engine, { auth });`,
  },
  setupClient: {
    title: "app/projects.tsx",
    lang: "tsx",
    code: `
const sync = createSyncClient({ schema, viewerId: user.id, realtime: false });

function Projects() {
  const projects = useLive(() => sync.db.project.orderBy("name").all);
  return projects.map((p) => <ProjectRow key={p.id} project={p} />);
}`,
  },
  swift: {
    title: "IssuesView.swift",
    lang: "swift",
    code: `
struct IssuesView: View {
  @Live(.where(\\.hidden == false).sorted(by: \\.updatedAt, .descending)) var issues: [Issue]
  var body: some View { List(issues) { Text($0.title) } }
}`,
  },
} as const;

export type SnippetName = keyof typeof SNIPPETS;
export type HighlightedSnippets = Record<SnippetName, { html: string; title: string; lang: string }>;
