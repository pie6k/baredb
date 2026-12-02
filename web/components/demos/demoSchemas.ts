import { createSchema, model, t } from "@clientdb/schema";

/** The two-device demo: a shared task list. */
export const task = model(
  {
    title: t.string(),
    done: t.boolean().default(false),
    createdAt: t.timestamp().defaultNow(),
  },
  { load: "eager" },
);

export const tasksSchema = createSchema({ task });

/** The "How it works" preview: the todos component from the code tab. */
export const todo = model(
  {
    title: t.string(),
    done: t.boolean().default(false),
    createdAt: t.timestamp().defaultNow(),
  },
  { load: "eager" },
);

export const todosSchema = createSchema({ todo });

/** The 100k demo: a big issue tracker. */
export const STATUSES = ["backlog", "todo", "in progress", "done"] as const;
export const ASSIGNEES = ["Alice", "Bob", "Carmen", "Dmitri", "Eve", "Farid", "Grace", "Hiro"] as const;

export const bigIssue = model(
  {
    number: t.number(),
    title: t.string(),
    status: t.enum(STATUSES),
    priority: t.number(),
    assignee: t.string(),
    updatedAt: t.number(),
  },
  { load: "eager", indexes: [["status", "updatedAt"], ["assignee"]] },
);

export const bigSchema = createSchema({ issue: bigIssue });
