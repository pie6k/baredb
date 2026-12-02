/**
 * Code shown on the landing page, all about one example app: projects with members and todos, some todos private.
 * The baredb snippets use the real API (see the docs), except clients marked "Soon" on the page.
 */
export const SNIPPETS = {
  schemaPrisma: {
    title: "prisma/schema.prisma",
    lang: "prisma",
    code: `
generator baredb {
  provider = "baredb-prisma"
  output   = "../src/generated/baredb"
}

model User {
  id           String   @id @default(uuid())
  name         String
  passwordHash String
  memberships  Member[]
}

model Project {
  id      String   @id @default(uuid())
  name    String
  members Member[]
  todos   Todo[]
}

model Member {
  id        String  @id @default(uuid())
  role      Role    @default(member)
  user      User    @relation(fields: [userId], references: [id])
  userId    String
  project   Project @relation(fields: [projectId], references: [id])
  projectId String
}

enum Role {
  member
  admin
}

model Todo {
  id        String   @id @default(uuid())
  title     String
  done      Boolean  @default(false)
  private   Boolean  @default(false)
  createdAt DateTime @default(now())
  project   Project  @relation(fields: [projectId], references: [id])
  projectId String
}`,
  },
  schemaFromPrisma: {
    title: "src/sync/schema.ts",
    lang: "ts",
    code: `
import { fromPrisma } from "@baredb/prisma";
import { datamodel } from "@/generated/baredb"; // written by the generator above

export const schema = fromPrisma(datamodel, {
  exclude: ["Session"],             // models never sent to devices
  omit: { User: ["passwordHash"] }, // columns that stay on the server
});
export type Schema = typeof schema;`,
  },
  schemaTs: {
    title: "src/sync/schema.ts",
    lang: "ts",
    code: `
import { model, schema as createSchema, t } from "@baredb/schema";

const user = model("user", { id: t.id(), name: t.string() });
const project = model("project", { id: t.id(), name: t.string() });
const member = model("member", {
  id: t.id(),
  userId: t.uuid(),
  projectId: t.uuid(),
  role: t.enum(["member", "admin"]).default("member"),
});
const todo = model("todo", {
  id: t.id(),
  projectId: t.uuid(),
  title: t.string(),
  done: t.boolean().default(false),
  private: t.boolean().default(false),
  createdAt: t.timestamp().defaultNow(),
});

export const schema = createSchema({ user, project, member, todo }, (relations) => [
  relations.belongsTo(member, "userId", user, { as: "user", inverse: "memberships" }),
  relations.belongsTo(member, "projectId", project, { as: "project", inverse: "members" }),
  relations.belongsTo(todo, "projectId", project, { as: "project", inverse: "todos" }),
]);
export type Schema = typeof schema;`,
  },
  permissions: {
    title: "src/sync/permissions.ts",
    lang: "ts",
    code: `
import { definePermissions, type RowRef } from "@baredb/server";
import { schema, type Schema } from "./schema";

export const permissions = definePermissions(schema, { viewer: "user" }, ($) => {
  // Permission helpers, reused by the rules below
  const isMember = (project: RowRef<Schema, "project">) => {
    return project.members.some((member) => {
      return member.userId.is($.viewer.id);
    });
  };

  const isAdmin = (project: RowRef<Schema, "project">) => {
    return project.members.some((member) => {
      return $.and(member.userId.is($.viewer.id), member.role.is("admin"));
    });
  };

  return {
    user: { read: (user) => user.id.is($.viewer.id) },
    project: { read: (project) => isMember(project) },
    member: { read: (member) => isMember(member.project) },
    todo: {
      read: (todo) => {
        // Members see todos that aren't private; admins see all of them
        const isNotPrivate = $.not(todo.private);
        const memberCanSee = $.and(isNotPrivate, isMember(todo.project));
        const adminCanSee = isAdmin(todo.project);

        return $.or(memberCanSee, adminCanSee);
      },
      create: { when: (todo) => isMember(todo.project) },
      update: { when: (todo) => isMember(todo.project), fields: ["title", "done"] },
    },
  };
});`,
  },
  route: {
    title: "src/app/api/sync/[...path]/route.ts",
    lang: "ts",
    code: `
import pg from "pg";
import { prismaTables } from "@baredb/prisma";
import { createEngine } from "@baredb/server";
import { baredbHandler } from "@baredb/server/next";
import { datamodel } from "@/generated/baredb";
import { getSession } from "@/lib/auth"; // your auth, e.g. Better Auth
import { permissions } from "@/sync/permissions";
import { schema } from "@/sync/schema";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const engine = createEngine({ schema, permissions, pool, tables: prismaTables(datamodel, schema) });

export const { GET, POST } = baredbHandler(engine, {
  auth: async (request) => {
    const session = await getSession(request);
    return session ? { tenantId: "default", viewerId: session.userId } : null;
  },
});`,
  },
  clientSync: {
    title: "src/sync/client.ts",
    lang: "ts",
    code: `
"use client";
import { createSyncClient, indexedDbStorage, type EntityOf } from "@baredb/client";
import { getCurrentUserId } from "@/lib/auth"; // your auth
import { schema, type Schema } from "./schema";

const userId = getCurrentUserId();

export const sync = createSyncClient({
  schema,
  viewerId: userId,
  url: "/api/sync", // the endpoint from step 3
  storage: indexedDbStorage({ name: \`baredb:\${userId}\`, schema }), // keeps the data on the device
});

export type Todo = EntityOf<Schema, "todo">;`,
  },
  clientLive: {
    title: "src/app/Todos.tsx · live()",
    lang: "tsx",
    code: `
import { live } from "@baredb/react";
import { sync } from "@/sync/client";

// live() re-renders the component when anything it read changes
export const Todos = live(({ projectId }: { projectId: string }) => {
  const todos = sync.db.todo.where({ projectId }).orderBy("createdAt").all;
  return (
    <ul>
      {todos.map((todo) => (
        <li key={todo.id}>
          <input type="checkbox" checked={todo.done} onChange={() => todo.update({ done: !todo.done })} />
          {todo.title}
        </li>
      ))}
    </ul>
  );
});`,
  },
  clientUseLive: {
    title: "src/app/Todos.tsx · useLive()",
    lang: "tsx",
    code: `
import { useLive } from "@baredb/react";
import { sync, type Todo } from "@/sync/client";

// useLive() re-renders the component when the value it returns changes
export function Todos({ projectId }: { projectId: string }) {
  const todos = useLive(() => sync.db.todo.where({ projectId }).orderBy("createdAt").all, [projectId]);
  return <ul>{todos.map((todo) => <TodoRow key={todo.id} todo={todo} />)}</ul>;
}

function TodoRow({ todo }: { todo: Todo }) {
  const done = useLive(() => todo.done, [todo]);
  const title = useLive(() => todo.title, [todo]);
  return (
    <li>
      <input type="checkbox" checked={done} onChange={() => todo.update({ done: !done })} />
      {title}
    </li>
  );
}`,
  },

  normalQuery: {
    title: "src/app/api/projects/[id]/todos/route.ts",
    lang: "ts",
    code: `
import { requireUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser(request);
  const { id } = await params;
  const member = await prisma.member.findFirst({ where: { projectId: id, userId: user.id } });
  if (!member) return new Response("Forbidden", { status: 403 });

  const todos = await prisma.todo.findMany({
    where: { projectId: id, ...(member.role === "admin" ? {} : { private: false }) },
    orderBy: { createdAt: "asc" },
  });
  return Response.json(todos);
}`,
  },
  normalMutation: {
    title: "src/app/api/todos/[id]/route.ts",
    lang: "ts",
    code: `
import { requireUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser(request);
  const { id } = await params;
  const todo = await prisma.todo.findUnique({ where: { id } });
  if (!todo) return new Response("Not found", { status: 404 });

  const member = await prisma.member.findFirst({ where: { projectId: todo.projectId, userId: user.id } });
  if (!member || (todo.private && member.role !== "admin")) return new Response("Forbidden", { status: 403 });

  const { done } = await request.json();
  return Response.json(await prisma.todo.update({ where: { id }, data: { done } }));
}

// …then POST and DELETE, and the same checks again for projects, members and comments.`,
  },
  normalView: {
    title: "src/app/Todos.tsx",
    lang: "tsx",
    code: `
"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Todo } from "@prisma/client";
import { ErrorMessage, Spinner } from "@/components/ui";

export function Todos({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const { data: todos, isPending, error } = useQuery<Todo[]>({
    queryKey: ["todos", projectId],
    queryFn: () => fetch(\`/api/projects/\${projectId}/todos\`).then((response) => response.json()),
  });
  const toggle = useMutation({
    mutationFn: (todo: Todo) =>
      fetch(\`/api/todos/\${todo.id}\`, { method: "PATCH", body: JSON.stringify({ done: !todo.done }) }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["todos", projectId] }),
  });

  if (isPending) return <Spinner />;
  if (error) return <ErrorMessage error={error} />;
  return (
    <ul>
      {todos.map((todo) => (
        <li key={todo.id}>
          <input type="checkbox" checked={todo.done} disabled={toggle.isPending} onChange={() => toggle.mutate(todo)} />
          {todo.title}
        </li>
      ))}
    </ul>
  );
}`,
  },

  localSchema: {
    title: "src/sync/schema.ts",
    lang: "ts",
    code: `
import { fromPrisma } from "@baredb/prisma";
import { datamodel } from "@/generated/baredb";

export const schema = fromPrisma(datamodel, {
  load: {
    Comment: { partial: ["todoId"] }, // too many to load up front: fetched per todo, when needed
  },
  // every other model loads all at once
});`,
  },
  localClient: {
    title: "src/sync/client.ts",
    lang: "ts",
    code: `
import { createSyncClient, indexedDbStorage } from "@baredb/client";
import { schema } from "./schema";

export const sync = createSyncClient({
  schema,
  viewerId: userId,
  storage: indexedDbStorage({ name: \`baredb:\${userId}\`, schema }),
});

await sync.ready(); // first visit: downloads the data. Later visits: reads it from the device.`,
  },
  localWrites: {
    title: "src/app/actions.ts",
    lang: "ts",
    code: `
import { sync } from "@/sync/client";

const { db } = sync;

const todo = db.todo.get(todoId)!;        // an object, not a promise
todo.update({ done: true });              // on screen now, saved in the background
todo.project.todos.where({ done: false }).count; // already counts the change

db.tx(() => {                             // several changes, saved together
  db.todo.create({ projectId: todo.projectId, title: "Write release notes" });
  todo.update({ title: "Ship v2" });
});

db.undo();                                // undo is built in`,
  },
  localCommentsLive: {
    title: "src/app/Comments.tsx · live()",
    lang: "tsx",
    code: `
import { useEffect } from "react";
import { live } from "@baredb/react";
import type { Todo } from "@/sync/client";
import { Spinner } from "@/components/ui";

export const Comments = live(({ todo }: { todo: Todo }) => {
  useEffect(() => void todo.comments.load(), [todo]); // fetches this todo's comments, once

  if (todo.comments.status !== "complete") return <Spinner />;
  return todo.comments.all.map((comment) => <p key={comment.id}>{comment.body}</p>);
});`,
  },
  localCommentsUseLive: {
    title: "src/app/Comments.tsx · useLive()",
    lang: "tsx",
    code: `
import { useEffect } from "react";
import { useLive } from "@baredb/react";
import type { Todo } from "@/sync/client";
import { Spinner } from "@/components/ui";

export function Comments({ todo }: { todo: Todo }) {
  useEffect(() => void todo.comments.load(), [todo]); // fetches this todo's comments, once
  const status = useLive(() => todo.comments.status, [todo]);
  const bodies = useLive(() => todo.comments.all.map((comment) => comment.body), [todo]);

  if (status !== "complete") return <Spinner />;
  return bodies.map((body, index) => <p key={index}>{body}</p>);
}`,
  },

  modelsClasses: {
    title: "src/sync/models.ts",
    lang: "ts",
    code: `
import { Model } from "@baredb/client";
import { schema } from "./schema";

export class Todo extends Model(schema, "todo") {
  toggle() {
    return this.update({ done: !this.done });
  }

  rename(title: string) {
    return this.update({ title: title.trim() });
  }
}

export class Project extends Model(schema, "project") {
  // Getters are reactive, like any field
  get openTodos() {
    return this.todos.where({ done: false });
  }

  get progress() {
    return this.todos.count ? 1 - this.openTodos.count / this.todos.count : 0;
  }
}`,
  },
  modelsClient: {
    title: "src/sync/client.ts",
    lang: "ts",
    code: `
import { createSyncClient } from "@baredb/client";
import { Project, Todo } from "./models";
import { schema } from "./schema";

export const sync = createSyncClient({
  schema,
  viewerId: userId,
  models: { todo: Todo, project: Project },
});

// Relations return your classes everywhere: project.todos holds Todo objects
declare module "@baredb/client" {
  interface Register {
    schema: typeof schema;
    models: { todo: Todo; project: Project };
  }
}`,
  },
  modelsLive: {
    title: "src/app/ProjectCard.tsx · live()",
    lang: "tsx",
    code: `
import { live } from "@baredb/react";
import type { Project } from "@/sync/models";

export const ProjectCard = live(({ project }: { project: Project }) => (
  <section>
    <h2>
      {project.name} · {Math.round(project.progress * 100)}% done
    </h2>
    {project.openTodos.all.map((todo) => (
      <button key={todo.id} onClick={() => todo.toggle()}>
        {todo.title}
      </button>
    ))}
  </section>
));`,
  },
  modelsUseLive: {
    title: "src/app/ProjectCard.tsx · useLive()",
    lang: "tsx",
    code: `
import { useLive } from "@baredb/react";
import type { Project, Todo } from "@/sync/models";

export function ProjectCard({ project }: { project: Project }) {
  const name = useLive(() => project.name, [project]);
  const progress = useLive(() => project.progress, [project]);
  const openTodos = useLive(() => project.openTodos.all, [project]);

  return (
    <section>
      <h2>
        {name} · {Math.round(progress * 100)}% done
      </h2>
      {openTodos.map((todo) => <OpenTodo key={todo.id} todo={todo} />)}
    </section>
  );
}

function OpenTodo({ todo }: { todo: Todo }) {
  const title = useLive(() => todo.title, [todo]);
  return <button onClick={() => todo.toggle()}>{title}</button>;
}`,
  },

  libReact: {
    title: "src/app/Progress.tsx",
    lang: "tsx",
    code: `
import { live, useLive } from "@baredb/react";
import type { Project } from "@/sync/client";

// With live(): re-renders when anything the component read changes
export const Progress = live(({ project }: { project: Project }) => (
  <progress value={project.todos.where({ done: true }).count} max={project.todos.count} />
));

// Or with the useLive() hook: re-renders when the returned value changes
export function ProgressWithHook({ project }: { project: Project }) {
  const done = useLive(() => project.todos.where({ done: true }).count, [project]);
  const total = useLive(() => project.todos.count, [project]);
  return <progress value={done} max={total} />;
}`,
  },
  libMobx: {
    title: "src/app/Progress.tsx",
    lang: "tsx",
    code: `
import * as mobx from "mobx";
import { makeAutoObservable } from "mobx";
import { observer } from "mobx-react-lite";
import { createSyncClient } from "@baredb/client";
import { mobxReactivity } from "@baredb/mobx";

// One option, and every entity, relation and query is MobX-observable
const sync = createSyncClient({ schema, viewerId, reactivity: mobxReactivity(mobx) });

class ProjectStats {
  constructor(private project: Project) {
    makeAutoObservable(this);
  }
  get progress() { // a normal MobX computed, over baredb data
    const { todos } = this.project;
    return todos.count ? todos.where({ done: true }).count / todos.count : 0;
  }
}

export const Progress = observer(({ stats }: { stats: ProjectStats }) => <progress value={stats.progress} />);`,
  },
  libVue: {
    title: "src/components/Todos.vue",
    lang: "vue",
    code: `
<script setup lang="ts">
// Live queries are Vue refs: use them in templates, computed() and watch()
import { useLive } from "@baredb/vue";
import { sync, type Project } from "@/sync/client";

const props = defineProps<{ project: Project }>();
const todos = useLive(() => props.project.todos.orderBy("createdAt").all);
</script>

<template>
  <label v-for="todo in todos" :key="todo.id">
    <input type="checkbox" :checked="todo.done" @change="todo.update({ done: !todo.done })" />
    {{ todo.title }}
  </label>
</template>`,
  },
  libSvelte: {
    title: "src/lib/Todos.svelte",
    lang: "svelte",
    code: `
<script lang="ts">
  // Live queries work like Svelte 5 runes
  import { live } from "@baredb/svelte";
  import type { Project } from "$lib/sync/client";

  let { project }: { project: Project } = $props();
  const todos = live(() => project.todos.orderBy("createdAt").all);
</script>

{#each todos.current as todo (todo.id)}
  <label>
    <input type="checkbox" checked={todo.done} onchange={() => todo.update({ done: !todo.done })} />
    {todo.title}
  </label>
{/each}`,
  },
  libSolid: {
    title: "src/Todos.tsx",
    lang: "tsx",
    code: `
import { For } from "solid-js";
import { createSyncClient } from "@baredb/client";
import { solidReactivity } from "@baredb/solid";

// baredb data becomes Solid signals: fine-grained updates, no hooks needed
const sync = createSyncClient({ schema, viewerId, reactivity: solidReactivity() });

export function Todos(props: { project: Project }) {
  return (
    <For each={props.project.todos.orderBy("createdAt").all}>
      {(todo) => (
        <label>
          <input type="checkbox" checked={todo.done} onChange={() => todo.update({ done: !todo.done })} />
          {todo.title}
        </label>
      )}
    </For>
  );
}`,
  },
  libVanilla: {
    title: "src/main.ts",
    lang: "ts",
    code: `
import { sync } from "./sync/client";

const { db } = sync;

// computed() and effect() work anywhere, without a UI library
const left = db.reactivity.computed(() => db.todo.where({ done: false }).count);

db.reactivity.effect(() => {
  document.title = \`\${left.get()} todos left\`;
});`,
  },

  realtimeClient: {
    title: "src/sync/client.ts",
    lang: "ts",
    code: `
import { createSyncClient } from "@baredb/client";

export const sync = createSyncClient({
  schema,
  viewerId: userId,
  realtime: true, // push over a WebSocket; false syncs on load, on focus and after writes
});`,
  },

  clientWeb: {
    title: "src/app/TodoRow.tsx",
    lang: "tsx",
    code: `
// React in the browser. Data is kept in IndexedDB.
import { live, useLive } from "@baredb/react";
import type { Todo } from "@/sync/client";

// With live()
export const TodoRow = live(({ todo }: { todo: Todo }) => (
  <label>
    <input type="checkbox" checked={todo.done} onChange={() => todo.update({ done: !todo.done })} />
    {todo.title}
  </label>
));

// Or with the useLive() hook
export function TodoRowWithHook({ todo }: { todo: Todo }) {
  const done = useLive(() => todo.done, [todo]);
  return (
    <label>
      <input type="checkbox" checked={done} onChange={() => todo.update({ done: !done })} />
      {todo.title}
    </label>
  );
}`,
  },
  clientSwift: {
    title: "TodosView.swift",
    lang: "swift",
    code: `
// SwiftUI on iPhone and Mac. Models are generated from your schema, data is kept in SQLite.
import BareDB
import SwiftUI

struct TodosView: View {
  @Live(.sorted(by: \\.createdAt)) var todos: [Todo]

  var body: some View {
    List(todos) { todo in
      Toggle(todo.title, isOn: Binding(
        get: { todo.done },
        set: { done in try? todo.update { $0.done = done } }
      ))
    }
  }
}`,
  },
  clientKotlin: {
    title: "TodosScreen.kt",
    lang: "kotlin",
    code: `
// Jetpack Compose on Android. Models are generated from your schema, data is kept in SQLite.
import dev.baredb.compose.collectAsState
import app.generated.baredb.Project
import app.generated.baredb.Todo

@Composable
fun TodosScreen(project: Project) {
  val todos by project.todos.orderBy(Todo::createdAt).collectAsState()

  LazyColumn {
    items(todos, key = { it.id }) { todo ->
      Row(verticalAlignment = Alignment.CenterVertically) {
        Checkbox(checked = todo.done, onCheckedChange = { done -> todo.update { it.done = done } })
        Text(todo.title)
      }
    }
  }
}`,
  },
  clientReactNative: {
    title: "src/sync/client.ts",
    lang: "tsx",
    code: `
// React Native on iOS and Android. The same components as on the web; data is kept in SQLite.
import { createSyncClient } from "@baredb/client";
import { sqliteStorage } from "@baredb/react-native";
import { schema } from "./schema";

export const sync = createSyncClient({
  schema,
  viewerId: userId,
  storage: sqliteStorage({ name: \`baredb-\${userId}\` }),
});`,
  },
  clientFlutter: {
    title: "lib/todos_view.dart",
    lang: "dart",
    code: `
// Flutter on any platform. Models are generated from your schema, data is kept in SQLite.
import 'package:baredb/baredb.dart';
import 'package:flutter/material.dart';
import 'generated/baredb.dart';

class TodosView extends StatelessWidget {
  const TodosView({super.key, required this.project});
  final Project project;

  @override
  Widget build(BuildContext context) => LiveBuilder(
        query: project.todos.orderBy((todo) => todo.createdAt),
        builder: (context, todos) => ListView(children: [
          for (final todo in todos)
            CheckboxListTile(
              value: todo.done,
              title: Text(todo.title),
              onChanged: (done) => todo.update(done: done),
            ),
        ]),
      );
}`,
  },
} as const;

export type SnippetName = keyof typeof SNIPPETS;
export type HighlightedSnippets = Record<SnippetName, { html: string; title: string; lang: string }>;
