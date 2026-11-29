// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { observer } from "mobx-react-lite";
import * as mobx from "mobx";
import { describe, expect, it } from "vitest";
import { createClient, type Reactivity } from "@clientdb/client";
import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { mobxReactivity } from "@clientdb/mobx";
import { ClientProvider, useLive } from "@clientdb/react";
import { generateId } from "@clientdb/schema";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDb(reactivity?: Reactivity) {
  const db = createClient({ schema: issuesSchema, reactivity, viewerId: generateId() });
  const teamId = generateId();
  db.ingest("team", [[teamId, "Team"]]);
  const meta = issuesSchema.meta.issue;
  const rows = Array.from({ length: 20 }, (_, i) => {
    const row: Record<string, unknown> = { id: generateId(), teamId, title: `Issue ${i}`, hidden: false, assigneeId: null, updatedAt: i, archivedAt: null, archivedBy: null };
    return meta.fieldNames.map((f) => row[f]);
  });
  db.ingest("issue", rows);
  return { db, teamId };
}

type Db = ReturnType<typeof createClient<IssuesSchema>>;

describe("useLive (default signals)", () => {
  it("re-renders only the row whose data changed, and the list only on membership changes", () => {
    const { db, teamId } = makeDb();
    const renders = new Map<string, number>();
    let listRenders = 0;

    function Row({ id }: { id: string }) {
      const title = useLive(() => db.issue.get(id)?.title, [id]);
      renders.set(id, (renders.get(id) ?? 0) + 1);
      return <li>{title}</li>;
    }
    function List() {
      const issues = useLive(() => db.team.get(teamId)!.issues.where({ hidden: false }).all);
      listRenders++;
      return <ul>{issues.map((i) => <Row key={i.id} id={i.id} />)}</ul>;
    }

    const view = render(<ClientProvider client={db}><List /></ClientProvider>);
    expect(view.container.querySelectorAll("li")).toHaveLength(20);
    const target = db.issue.all[3]!;
    act(() => void (target.title = "Changed"));
    expect(view.container.textContent).toContain("Changed");
    expect(renders.get(target.id)).toBe(2);
    expect([...renders.values()].filter((n) => n > 1)).toHaveLength(1);
    expect(listRenders).toBe(1);

    act(() => void (target.hidden = true));
    expect(view.container.querySelectorAll("li")).toHaveLength(19);
    expect(listRenders).toBe(2);
  });
});

describe("observer components (MobX adapter)", () => {
  it("re-renders only affected observer components and needs no hooks", () => {
    const { db, teamId } = makeDb(mobxReactivity(mobx));
    const renders = new Map<string, number>();
    let listRenders = 0;

    const Row = observer(({ issue }: { issue: ReturnType<Db["issue"]["get"]> & {} }) => {
      renders.set(issue.id, (renders.get(issue.id) ?? 0) + 1);
      return <li>{issue.title}</li>;
    });
    const List = observer(() => {
      listRenders++;
      const issues = db.team.get(teamId)!.issues.where({ hidden: false }).all;
      return <ul>{issues.map((i) => <Row key={i.id} issue={i} />)}</ul>;
    });

    const view = render(<List />);
    expect(view.container.querySelectorAll("li")).toHaveLength(20);
    const target = db.issue.all[5]!;
    act(() => void (target.title = "Mobx changed"));
    expect(view.container.textContent).toContain("Mobx changed");
    expect(renders.get(target.id)).toBe(2);
    expect([...renders.values()].filter((n) => n > 1)).toHaveLength(1);
    expect(listRenders).toBe(1);

    act(() => void (target.hidden = true));
    expect(view.container.querySelectorAll("li")).toHaveLength(19);
  });

  it("refuses useLive under MobX reactivity", () => {
    const { db } = makeDb(mobxReactivity(mobx));
    function Bad() {
      useLive(() => db.issue.count);
      return null;
    }
    const error = console.error;
    console.error = () => {};
    try {
      expect(() => render(<ClientProvider client={db}><Bad /></ClientProvider>)).toThrow(/observer/);
    } finally {
      console.error = error;
    }
  });
});
