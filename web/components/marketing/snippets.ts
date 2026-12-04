/**
 * Code shown on the landing page, all about one example app: projects with members and todos, some todos private.
 * The clientdb snippets use the real API (see the docs), except clients marked "Soon" on the page.
 */
export const SNIPPETS = {
  schemaPrisma: {
    title: "prisma/schema.prisma",
    lang: "prisma",
    code: `
generator clientdb {
  provider = "clientdb-prisma"
  output   = "../src/generated/clientdb"
}

model User {
  id           String   @id @default(uuid())
  name         String
  passwordHash String
  memberships  Member[]
  todos        Todo[]
  comments     Comment[]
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
  isPrivate Boolean  @default(false)
  createdAt DateTime @default(now())
  project   Project  @relation(fields: [projectId], references: [id])
  projectId String
  author    User     @relation(fields: [authorId], references: [id])
  authorId  String
  comments  Comment[]
}

model Comment {
  id       String @id @default(uuid())
  body     String
  todo     Todo   @relation(fields: [todoId], references: [id], onDelete: Cascade)
  todoId   String
  author   User   @relation(fields: [authorId], references: [id])
  authorId String
}`,
  },
  schemaFromPrisma: {
    title: "src/sync/schema.ts",
    lang: "ts",
    code: `
import { fromPrisma } from "@clientdb/prisma";
import { prismaModels } from "@/generated/clientdb"; // written by the generator above

// Relations and onDelete come from schema.prisma: onDelete: Cascade deletes comments with their todo, on devices too.
// Auth models (Session, Account, …) never sync. Columns that look secret need a decision:
export const schema = fromPrisma(prismaModels, {
  omit: { User: ["passwordHash"] }, // stays on the server
  models: {
    // loaded when the app starts; other models load when something reads them
    User: { load: "eager" },
    Project: { load: "eager" },
    Member: { load: "eager" },
    Todo: { load: "eager" },
  },
});
export type Schema = typeof schema;`,
  },
  schemaTs: {
    title: "src/sync/schema.ts",
    lang: "ts",
    code: `
import { createSchema, model, t } from "@clientdb/schema";

// Each model gets an id. t.belongsTo adds the key column (member.user → member.userId) and both sides of the relation.
// Eager models load when the app starts; the others when something reads them.
const user = model({ name: t.string() }, { load: "eager" });
const project = model({ name: t.string() }, { load: "eager" });
const member = model(
  {
    user: t.belongsTo("user", { inverse: "memberships" }),
    project: t.belongsTo("project", { inverse: "members" }),
    role: t.enum(["member", "admin"]).default("member"),
  },
  { load: "eager" },
);
const todo = model(
  {
    project: t.belongsTo("project", { inverse: "todos" }),
    author: t.belongsTo("user", { inverse: "todos" }),
    title: t.string(),
    done: t.boolean().default(false),
    isPrivate: t.boolean().default(false),
    createdAt: t.timestamp().defaultNow(),
  },
  { load: "eager" },
);
const comment = model({
  // comments are deleted with their todo (and come back with it on undo)
  todo: t.belongsTo("todo", { inverse: "comments", onDelete: "cascade" }),
  author: t.belongsTo("user", { inverse: "comments" }),
  body: t.string(),
});

// Models are named by their key
export const schema = createSchema({ user, project, member, todo, comment });
export type Schema = typeof schema;`,
  },
  permissionsBase: {
    title: "src/sync/permissions/project.ts",
    lang: "ts",
    code: `
import { defineModelRules, defineRule } from "@clientdb/server";
import { schema } from "../schema";

// Typed conditions, reused by the rules of other models. $.viewer is the signed-in user.
export const isMember = defineRule(schema, "project", (project, $) => {
  return project.members.some((member) => {
    return member.userId.is($.viewer.id);
  });
});

export const isAdmin = defineRule(schema, "project", (project, $) => {
  return project.members.some((member) => {
    return $.and(member.userId.is($.viewer.id), member.role.is("admin"));
  });
});

export const projectRules = defineModelRules(schema, "project", {
  read: (project) => {
    return isMember(project);
  },
});`,
  },
  permissionsTodo: {
    title: "src/sync/permissions/todo.ts",
    lang: "ts",
    code: `
import { defineModelRules } from "@clientdb/server";
import { schema } from "../schema";
import { isAdmin, isMember } from "./project";

export const todoRules = defineModelRules(schema, "todo", {
  read: (todo, $) => {
    // Members see todos that aren't private; a private todo is seen by its author and by admins
    return $.anyOf({
      shared: [todo.isPrivate.is(false), isMember(todo.project)],
      author: todo.authorId.is($.viewer.id),
      admin: isAdmin(todo.project),
    });
  },
  create: {
    when: (todo) => {
      return isMember(todo.project);
    },
    enforce: ($) => ({ authorId: $.viewer.id }), // must equal the signed-in user, or the write is rejected
  },
  update: {
    when: (todo) => {
      return isMember(todo.project);
    },
    fields: ["title", "done"],
  },
});

// A comment is readable whenever its todo is
export const commentRules = defineModelRules(schema, "comment", {
  read: (comment, $) => {
    return $.canRead(comment.todo);
  },
  create: {
    when: (comment, $) => {
      return $.canRead(comment.todo);
    },
    enforce: ($) => ({ authorId: $.viewer.id }),
  },
});`,
  },
  permissionsIndex: {
    title: "src/sync/permissions/index.ts",
    lang: "ts",
    code: `
import { definePermissions } from "@clientdb/server";
import { schema } from "../schema";
import { memberRules } from "./member";
import { projectRules } from "./project";
import { commentRules, todoRules } from "./todo";
import { userRules } from "./user";

// A model without a read rule is an error in development; mark models devices never see \`serverOnly\` in the schema
export const permissions = definePermissions(schema, [userRules, projectRules, memberRules, todoRules, commentRules]);`,
  },
  route: {
    title: "src/app/api/sync/[...path]/route.ts",
    lang: "ts",
    code: `
import { createEngine } from "@clientdb/server";
import { clientdbHandler } from "@clientdb/server/next";
import { getSession } from "@/lib/auth"; // your auth, e.g. Better Auth
import { permissions } from "@/sync/permissions";

const engine = createEngine({ permissions });

export const { GET, POST } = clientdbHandler(engine, {
  // Who is asking: the signed-in user, or null
  session: async (request) => {
    const session = await getSession(request);
    if (!session) {
      return null;
    }
    return { viewer: session.userId };
  },
});`,
  },
  clientSync: {
    title: "src/sync/db.ts",
    lang: "ts",
    code: `
"use client";
import { createDatabaseClient, indexedDb, type EntitiesOf } from "@clientdb/client";
import { schema, type Schema } from "./schema";

// Talks to /api/sync, the endpoint from step 3. Who the user is comes from the server.
export const db = createDatabaseClient({
  schema,
  storage: indexedDb(), // keeps the data on the device
});

export type DB = EntitiesOf<Schema>;
export type Todo = DB["Todo"];
export type Project = DB["Project"];`,
  },
  clientLive: {
    title: "src/app/Todos.tsx · live()",
    lang: "tsx",
    code: `
import { live } from "@clientdb/react";
import { db } from "@/sync/db";

// live() re-renders the component when anything it read changes
export const Todos = live(({ projectId }: { projectId: string }) => {
  const todos = db.todo.where({ projectId }).orderBy("createdAt").all;
  return (
    <ul>
      {todos.map((todo) => {
        return (
          <li key={todo.id}>
            <input type="checkbox" checked={todo.done} onChange={() => { todo.update({ done: !todo.done }); }} />
            {todo.title}
          </li>
        );
      })}
    </ul>
  );
});`,
  },
  clientUseLive: {
    title: "src/app/Todos.tsx · useLive()",
    lang: "tsx",
    code: `
import { live, useLive } from "@clientdb/react";
import { db, type Todo } from "@/sync/db";

// useLive() re-renders the component when the value it returns changes
export function Todos({ projectId }: { projectId: string }) {
  const todos = useLive(() => {
    return db.todo.where({ projectId }).orderBy("createdAt").all;
  });
  return (
    <ul>
      {todos.map((todo) => {
        return <TodoRow key={todo.id} todo={todo} />;
      })}
    </ul>
  );
}

// Rows read several fields: live() tracks them all
const TodoRow = live(({ todo }: { todo: Todo }) => {
  return (
    <li>
      <input type="checkbox" checked={todo.done} onChange={() => { todo.update({ done: !todo.done }); }} />
      {todo.title}
    </li>
  );
});`,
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
    where: { projectId: id, ...(member.role === "admin" ? {} : { isPrivate: false }) },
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
  if (!member || (todo.isPrivate && member.role !== "admin")) return new Response("Forbidden", { status: 403 });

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
import { fromPrisma } from "@clientdb/prisma";
import { prismaModels } from "@/generated/clientdb";

export const schema = fromPrisma(prismaModels, {
  omit: { User: ["passwordHash"] },
  models: {
    User: { load: "eager" },
    Project: { load: "eager" },
    Member: { load: "eager" },
    Todo: { load: "eager" },
  },
});
export type Schema = typeof schema;`,
  },
  localClient: {
    title: "src/sync/db.ts",
    lang: "ts",
    code: `
import { createDatabaseClient, indexedDb, type EntitiesOf } from "@clientdb/client";
import { schema, type Schema } from "./schema";

// First visit: downloads the data. Later visits: reads it from the device.
export const db = createDatabaseClient({ schema, storage: indexedDb() });

export type Todo = EntitiesOf<Schema>["Todo"];`,
  },
  localWrites: {
    title: "src/app/actions.ts",
    lang: "ts",
    code: `
import { db, type Todo } from "@/sync/db";

export function completeTodo(todo: Todo) {
  todo.update({ done: true }); // on screen now, saved in the background
  return todo.project.todos.where({ done: false }).count; // already counts the change
}

export function shipRelease(todo: Todo) {
  // several changes, saved together
  db.$transaction(() => {
    db.todo.create({ projectId: todo.projectId, authorId: db.$viewerId!, title: "Write release notes" });
    todo.update({ title: "Ship v2" });
  });
}

export function undoLastChange() {
  db.$undo(); // undo is built in
}`,
  },
  localCommentsLive: {
    title: "src/app/Comments.tsx · live()",
    lang: "tsx",
    code: `
import { live } from "@clientdb/react";
import type { Todo } from "@/sync/db";
import { Spinner } from "@/components/ui";

export const Comments = live(({ todo }: { todo: Todo }) => {
  const comments = todo.comments.all; // the first read fetches this todo's comments

  if (todo.comments.isLoading) {
    return <Spinner />;
  }
  return comments.map((comment) => {
    return <p key={comment.id}>{comment.body}</p>;
  });
});`,
  },
  localCommentsUseLive: {
    title: "src/app/Comments.tsx · useLive()",
    lang: "tsx",
    code: `
import { useLive } from "@clientdb/react";
import type { Todo } from "@/sync/db";
import { Spinner } from "@/components/ui";

export function Comments({ todo }: { todo: Todo }) {
  // The first read fetches this todo's comments
  const bodies = useLive(() => {
    return todo.comments.all.map((comment) => {
      return comment.body;
    });
  });
  const isLoading = useLive(() => {
    return todo.comments.isLoading;
  });

  if (isLoading) {
    return <Spinner />;
  }
  return bodies.map((body, index) => {
    return <p key={index}>{body}</p>;
  });
}`,
  },

  modelsClasses: {
    title: "src/sync/models.ts",
    lang: "ts",
    code: `
import { Model } from "@clientdb/client";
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
    title: "src/sync/db.ts",
    lang: "ts",
    code: `
import { createDatabaseClient, indexedDb } from "@clientdb/client";
import { Project, Todo } from "./models";
import { schema } from "./schema";

export const db = createDatabaseClient({
  schema,
  storage: indexedDb(),
  models: { todo: Todo, project: Project },
});

// Relations return your classes everywhere: project.todos holds Todo objects (same classes as in models)
declare module "@clientdb/client" {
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
import { live } from "@clientdb/react";
import type { Project } from "@/sync/models";

export const ProjectCard = live(({ project }: { project: Project }) => {
  return (
    <section>
      <h2>
        {project.name} · {Math.round(project.progress * 100)}% done
      </h2>
      {project.openTodos.all.map((todo) => {
        return (
          <button key={todo.id} onClick={() => { todo.toggle(); }}>
            {todo.title}
          </button>
        );
      })}
    </section>
  );
});`,
  },
  modelsUseLive: {
    title: "src/app/ProjectCard.tsx · useLive()",
    lang: "tsx",
    code: `
import { live, useLive } from "@clientdb/react";
import type { Project, Todo } from "@/sync/models";

export function ProjectCard({ project }: { project: Project }) {
  const name = useLive(() => {
    return project.name;
  });
  const progress = useLive(() => {
    return project.progress;
  });
  const openTodos = useLive(() => {
    return project.openTodos.all;
  });

  return (
    <section>
      <h2>
        {name} · {Math.round(progress * 100)}% done
      </h2>
      {openTodos.map((todo) => {
        return <OpenTodo key={todo.id} todo={todo} />;
      })}
    </section>
  );
}

const OpenTodo = live(({ todo }: { todo: Todo }) => {
  return <button onClick={() => { todo.toggle(); }}>{todo.title}</button>;
});`,
  },

  libReact: {
    title: "src/app/Progress.tsx",
    lang: "tsx",
    code: `
import { live, useLive } from "@clientdb/react";
import type { Project } from "@/sync/db";

// With live(): re-renders when anything the component read changes
export const Progress = live(({ project }: { project: Project }) => {
  return <progress value={project.todos.where({ done: true }).count} max={project.todos.count} />;
});

// Or with the useLive() hook: re-renders when the returned value changes
export function ProgressWithHook({ project }: { project: Project }) {
  const done = useLive(() => {
    return project.todos.where({ done: true }).count;
  });
  const total = useLive(() => {
    return project.todos.count;
  });
  return <progress value={done} max={total} />;
}`,
  },
  libMobx: {
    title: "src/app/Progress.tsx",
    lang: "tsx",
    code: `
import { makeAutoObservable } from "mobx";
import { observer } from "mobx-react-lite";
import { createDatabaseClient } from "@clientdb/client";
import { mobxReactivity } from "@clientdb/mobx";
import type { Project } from "@/sync/db";
import { schema } from "@/sync/schema";

// One option, and every entity, relation and query is MobX-observable
export const db = createDatabaseClient({ schema, reactivity: mobxReactivity() });

class ProjectStats {
  constructor(private project: Project) {
    makeAutoObservable(this);
  }

  // a normal MobX computed, over clientdb data
  get progress() {
    const { todos } = this.project;
    return todos.count ? todos.where({ done: true }).count / todos.count : 0;
  }
}

export const Progress = observer(({ stats }: { stats: ProjectStats }) => {
  return <progress value={stats.progress} />;
});`,
  },
  libVue: {
    title: "src/components/Todos.vue",
    lang: "vue",
    code: `
<script setup lang="ts">
// Live queries are Vue refs: use them in templates, computed() and watch()
import { useLive } from "@clientdb/vue";
import type { Project } from "@/sync/db";

const props = defineProps<{ project: Project }>();
const todos = useLive(() => {
  return props.project.todos.orderBy("createdAt").all;
});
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
  import { live } from "@clientdb/svelte";
  import type { Project } from "$lib/sync/db";

  let { project }: { project: Project } = $props();
  const todos = live(() => {
    return project.todos.orderBy("createdAt").all;
  });
</script>

{#each todos.current as todo (todo.id)}
  <label>
    <input type="checkbox" checked={todo.done} onchange={() => { todo.update({ done: !todo.done }); }} />
    {todo.title}
  </label>
{/each}`,
  },
  libSolid: {
    title: "src/Todos.tsx",
    lang: "tsx",
    code: `
import { For } from "solid-js";
import { createDatabaseClient } from "@clientdb/client";
import { solidReactivity } from "@clientdb/solid";
import type { Project } from "./sync/db";
import { schema } from "./sync/schema";

// clientdb data becomes Solid signals: fine-grained updates, no hooks needed
export const db = createDatabaseClient({ schema, reactivity: solidReactivity() });

export function Todos(props: { project: Project }) {
  return (
    <For each={props.project.todos.orderBy("createdAt").all}>
      {(todo) => (
        <label>
          <input type="checkbox" checked={todo.done} onChange={() => { todo.update({ done: !todo.done }); }} />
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
import { db } from "./sync/db";

// db.$computed() and db.$effect() work anywhere, without a UI library
const left = db.$computed(() => {
  return db.todo.where({ done: false }).count;
});

db.$effect(() => {
  document.title = \`\${left.get()} todos left\`;
});`,
  },

  realtimeClient: {
    title: "src/sync/db.ts",
    lang: "ts",
    code: `
import { createDatabaseClient, indexedDb } from "@clientdb/client";
import { schema } from "./schema";

export const db = createDatabaseClient({
  schema,
  storage: indexedDb(),
  live: true, // push over a WebSocket; without it, syncs on load, on focus and after writes
});`,
  },

  clientWeb: {
    title: "src/app/TodoRow.tsx",
    lang: "tsx",
    code: `
// React in the browser. Data is kept in IndexedDB.
import { live, useLive } from "@clientdb/react";
import type { Todo } from "@/sync/db";

// With live()
export const TodoRow = live(({ todo }: { todo: Todo }) => {
  return (
    <label>
      <input type="checkbox" checked={todo.done} onChange={() => { todo.update({ done: !todo.done }); }} />
      {todo.title}
    </label>
  );
});

// Or with the useLive() hook
export function TodoRowWithHook({ todo }: { todo: Todo }) {
  const { done, title } = useLive(() => {
    return { done: todo.done, title: todo.title };
  });
  return (
    <label>
      <input type="checkbox" checked={done} onChange={() => { todo.update({ done: !done }); }} />
      {title}
    </label>
  );
}`,
  },
  clientSwift: {
    title: "TodosView.swift",
    lang: "swift",
    code: `
// SwiftUI on iPhone and Mac. Models are generated from your schema, data is kept in SQLite.
import ClientDB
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
import com.clientdb.compose.collectAsState
import app.generated.clientdb.Project
import app.generated.clientdb.Todo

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
    title: "src/sync/db.ts",
    lang: "tsx",
    code: `
// React Native on iOS and Android. The same components as on the web; data is kept in SQLite.
import { createDatabaseClient } from "@clientdb/client";
import { sqlite } from "@clientdb/react-native";
import { schema } from "./schema";

export const db = createDatabaseClient({ schema, storage: sqlite() });`,
  },
  clientFlutter: {
    title: "lib/todos_view.dart",
    lang: "dart",
    code: `
// Flutter on any platform. Models are generated from your schema, data is kept in SQLite.
import 'package:clientdb/clientdb.dart';
import 'package:flutter/material.dart';
import 'generated/clientdb.dart';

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
