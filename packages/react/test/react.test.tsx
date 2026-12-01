// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { observer } from "mobx-react-lite";
import * as mobx from "mobx";
import { StrictMode, useState } from "react";
import { describe, expect, it } from "vitest";
import { createClient, type Reactivity } from "@clientdb/client";
import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { mobxReactivity } from "@clientdb/mobx";
import { ClientProvider, live, useLive } from "@clientdb/react";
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

/** Teams arrive before their issues, like the README's uploads before their files (both eager). */
function teamsThenIssues(reactivity?: Reactivity) {
  const db = createClient({ schema: issuesSchema, reactivity, viewerId: generateId() });
  const teams = [generateId(), generateId()];
  db.ingest("team", teams.map((id, i) => [id, `Team ${i}`]));
  const addIssues = (teamId: string, count: number) =>
    db.ingest("issue", Array.from({ length: count }, (_, i) => [generateId(), teamId, `Issue ${i}`, false, null, i, null, null]));
  return { db, teams, addIssues };
}

function captureWarnings() {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message: unknown) => void warnings.push(String(message));
  return { warnings, restore: () => (console.warn = original) };
}

describe("live() components", () => {
  it("track every read during render: relation counts and fields update, only the affected row re-renders", () => {
    const { db, teams, addIssues } = teamsThenIssues();
    const renders = new Map<string, number>();
    const TeamRow = live(({ team }: { team: NonNullable<ReturnType<Db["team"]["get"]>> }) => {
      renders.set(team.id, (renders.get(team.id) ?? 0) + 1);
      return <li>{team.name} · {team.issues.count} issues</li>;
    });
    function Teams() {
      const all = useLive(() => db.team.all);
      return <ul>{all.map((t) => <TeamRow key={t.id} team={t} />)}</ul>;
    }
    const { warnings, restore } = captureWarnings();
    try {
      const view = render(<Teams />);
      expect(view.container.textContent).toBe("Team 0 · 0 issuesTeam 1 · 0 issues");
      act(() => addIssues(teams[0]!, 3));
      expect(view.container.textContent).toBe("Team 0 · 3 issuesTeam 1 · 0 issues");
      expect(renders.get(teams[0]!)).toBe(2);
      expect(renders.get(teams[1]!)).toBe(1);
      act(() => void (db.team.get(teams[1]!)!.name = "Renamed"));
      expect(view.container.textContent).toBe("Team 0 · 3 issuesRenamed · 0 issues");
      expect(renders.get(teams[0]!)).toBe(2);
      view.unmount();
      // Unmounted components are unsubscribed.
      act(() => addIssues(teams[0]!, 1));
      expect(renders.get(teams[0]!)).toBe(2);
      expect(warnings).toEqual([]);
    } finally {
      restore();
    }
  });

  it("keep their subscription across a StrictMode remount and support hooks", () => {
    const { db, teams, addIssues } = teamsThenIssues();
    const Count = live(({ teamId }: { teamId: string }) => {
      const [suffix] = useState(" issues");
      return <span>{db.team.get(teamId)!.issues.count}{suffix}</span>;
    });
    const view = render(<StrictMode><Count teamId={teams[0]!} /></StrictMode>);
    expect(view.container.textContent).toBe("0 issues");
    act(() => addIssues(teams[0]!, 2));
    expect(view.container.textContent).toBe("2 issues");
  });

  it("work with MobX reactivity through ClientProvider", () => {
    const { db, teams, addIssues } = teamsThenIssues(mobxReactivity(mobx));
    const Count = live(({ teamId }: { teamId: string }) => <span>{db.team.get(teamId)!.issues.count}</span>);
    const view = render(<ClientProvider client={db}><Count teamId={teams[0]!} /></ClientProvider>);
    act(() => addIssues(teams[0]!, 4));
    expect(view.container.textContent).toBe("4");
  });

  it("dev warning: entity reads during render outside useLive/live() are reported once", () => {
    const { db, teams, addIssues } = teamsThenIssues();
    // The pattern the README used to teach: per-row data read outside useLive goes stale ("0 issues").
    function Teams() {
      const all = useLive(() => db.team.all);
      return <ul>{all.map((t) => <li key={t.id}>{t.issues.count} issues</li>)}</ul>;
    }
    const { warnings, restore } = captureWarnings();
    try {
      const view = render(<Teams />);
      act(() => addIssues(teams[0]!, 3));
      expect(view.container.textContent).toBe("0 issues0 issues");
      expect(warnings).toEqual([expect.stringMatching(/^clientdb: team\.issues read during render outside useLive\(\)\/live\(\); this component won't update/)]);
      // Outside render (event handlers, effects, tests) reads are fine.
      void db.team.get(teams[0]!)!.name;
      expect(warnings).toHaveLength(1);
    } finally {
      restore();
    }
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
