import { model, schema, t } from "@clientdb/schema";

/** The two-device demo: a shared task list. */
export const task = model("task", {
  id: t.id(),
  title: t.string(),
  done: t.boolean().default(false),
  createdAt: t.timestamp().defaultNow(),
});

export const tasksSchema = schema({ task });

/** The "How it works" preview: the todos component from the code tab. */
export const todo = model("todo", {
  id: t.id(),
  title: t.string(),
  done: t.boolean().default(false),
  createdAt: t.timestamp().defaultNow(),
});

export const todosSchema = schema({ todo });

/** The 100k demo: a big issue tracker. */
export const STATUSES = ["backlog", "todo", "in progress", "done"] as const;
export const ASSIGNEES = ["Alice", "Bob", "Carmen", "Dmitri", "Eve", "Farid", "Grace", "Hiro"] as const;

export const bigIssue = model(
  "issue",
  {
    id: t.id(),
    number: t.number(),
    title: t.string(),
    status: t.enum(STATUSES),
    priority: t.number(),
    assignee: t.string(),
    updatedAt: t.number(),
  },
  { indexes: [["status", "updatedAt"], ["assignee"]] },
);

export const bigSchema = schema({ issue: bigIssue });
