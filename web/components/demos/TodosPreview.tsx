"use client";

import { createDatabaseClient, type BareDb, type EntityOf } from "@baredb/client";
import { LoopbackServer } from "@baredb/client/testing";
import { live, useLive } from "@baredb/react";
import { CheckIcon } from "lucide-react";
import { useState } from "react";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { todosSchema } from "./demoSchemas";

type Todo = EntityOf<typeof todosSchema, "todo">;

const SEED = [
  { id: "p1", title: "Sketch the landing page", done: true, createdAt: 1 },
  { id: "p2", title: "Write the pricing copy", done: false, createdAt: 2 },
  { id: "p3", title: "Record the demo video", done: false, createdAt: 3 },
];

function createDemo() {
  const server = new LoopbackServer(todosSchema);
  server.seed("todo", SEED);
  let db: BareDb<typeof todosSchema>;
  const transport = server.connect((packet) => setTimeout(() => db.$receive(packet), 300));
  db = createDatabaseClient({
    schema: todosSchema,
    sync: false,
    transport: { send: (txs) => void setTimeout(() => transport.send(txs), 300) },
  });
  db.$ingest("todo", server.snapshot("todo"));
  return db;
}

/** The `Todos` component from the code tab, running on a real baredb client with a simulated 300 ms server. */
export function TodosPreview() {
  const [db] = useState(createDemo);
  const todos = useLive(() => db.todo.orderBy("createdAt").all);
  const pending = useLive(() => db.$pendingCount);
  return (
    <Frame>
      <List>
        {todos.map((todo) => (
          <TodoRow key={todo.id} todo={todo} />
        ))}
      </List>
      <Status data-saving={pending > 0 || undefined}>
        {pending > 0 ? "Saving in the background…" : "Saved to the server"}
      </Status>
    </Frame>
  );
}

const TodoRow = live(({ todo }: { todo: Todo }) => (
  <li>
    <Row data-done={todo.done || undefined}>
      <Box type="checkbox" checked={todo.done} onChange={() => todo.update({ done: !todo.done })} />
      <Check aria-hidden>{todo.done && <CheckIcon />}</Check>
      {todo.title}
    </Row>
  </li>
));

const Frame = styled.div`
  ${theme.flex.column.gap("related")}
  padding: ${theme.size(4)};
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.lg};
  ${theme.color.canvas.asBg}
`;

const List = styled.ul`
  ${theme.flex.column.gap("tight")}
`;

const Row = styled.label`
  position: relative;
  ${theme.flex.alignCenter.gap("inline")}
  padding: ${theme.size(2.5)} ${theme.size(3)};
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.md};
  ${theme.type.body}
  cursor: pointer;
  ${theme.motion.transition("colors")}
  ${theme.state.hover(theme.color.sunken.alpha(50).asBg)}

  &[data-done] {
    ${theme.color.textSecondary.asColor}
    text-decoration: line-through;
  }
`;

const Box = styled.input`
  position: absolute;
  opacity: 0;
  pointer-events: none;
`;

const Check = styled.span`
  ${theme.flex.center}
  flex-shrink: 0;
  width: ${theme.size(4.5)};
  height: ${theme.size(4.5)};
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.sm};
  ${theme.icon.size(theme.size(3))}

  [data-done] > & {
    border-color: transparent;
    ${theme.color.brand.asSurface}
  }
  input:focus-visible + & {
    outline: 2px solid ${theme.color.brand};
    outline-offset: 2px;
  }
`;

const Status = styled.p`
  ${theme.type.caption.secondary}

  &[data-saving] {
    ${theme.color.brand.asColor}
  }
`;
