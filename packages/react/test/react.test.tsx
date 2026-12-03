// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { observer } from "mobx-react-lite";
import * as mobx from "mobx";
import { StrictMode, useState } from "react";
import { describe, expect, it } from "vitest";
import {
  createDatabaseClient,
  type QueryRequest,
  type QueryResult,
  type Reactivity,
  type ReadOnlyClientDb,
  type SyncAction,
  type WireTransaction,
} from "@clientdb/client";
import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { mobxReactivity } from "@clientdb/mobx";
import { DatabaseProvider, live, useDatabase, useLive, useTransactionErrors } from "@clientdb/react";
import { generateId } from "@clientdb/schema";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDb(reactivity?: Reactivity) {
  const db = createDatabaseClient({ schema: issuesSchema, reactivity, network: false });
  const teamId = generateId();
  db.$ingest("team", [[teamId, "Team"]]);
  const meta = issuesSchema.meta.issue;
  const rows = Array.from({ length: 20 }, (_, i) => {
    const row: Record<string, unknown> = { id: generateId(), teamId, title: `Issue ${i}`, hidden: false, assigneeId: null, updatedAt: i, archivedAt: null, archivedBy: null };
    return meta.fieldNames.map((f) => row[f]);
  });
  db.$ingest("issue", rows);
  return { db, teamId };
}

type Db = ReturnType<typeof createDatabaseClient<IssuesSchema>>;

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

    const view = render(<DatabaseProvider db={db}><List /></DatabaseProvider>);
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
  const db = createDatabaseClient({ schema: issuesSchema, reactivity, network: false });
  const teams = [generateId(), generateId()];
  db.$ingest("team", teams.map((id, i) => [id, `Team ${i}`]));
  const addIssues = (teamId: string, count: number) =>
    db.$ingest("issue", Array.from({ length: count }, (_, i) => [generateId(), teamId, `Issue ${i}`, false, null, i, null, null]));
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

  it("work with MobX reactivity through DatabaseProvider", () => {
    const { db, teams, addIssues } = teamsThenIssues(mobxReactivity(mobx));
    const Count = live(({ teamId }: { teamId: string }) => <span>{db.team.get(teamId)!.issues.count}</span>);
    const view = render(<DatabaseProvider db={db}><Count teamId={teams[0]!} /></DatabaseProvider>);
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
      expect(() => render(<DatabaseProvider db={db}><Bad /></DatabaseProvider>)).toThrow(/observer/);
    } finally {
      console.error = error;
    }
  });
});

describe("DatabaseProvider", () => {
  it("renders the fallback until the database is ready, then the children with useDatabase()", async () => {
    const { db, teamId } = makeDb();
    let release!: () => void;
    const ready = new Promise<void>((resolve) => (release = resolve));
    const gated = Object.assign(Object.create(db) as Db, { $ready: () => ready });
    function TeamName() {
      const database = useDatabase<Db>();
      return <p>{useLive(() => database.team.get(teamId)?.name)}</p>;
    }
    const view = render(
      <DatabaseProvider db={gated} ready fallback={<p>Loading…</p>}>
        <TeamName />
      </DatabaseProvider>,
    );
    expect(view.container.textContent).toBe("Loading…");
    await act(async () => release());
    expect(view.container.textContent).toBe("Team");
  });

  it("useDatabase() explains a missing provider", () => {
    function Orphan() {
      useDatabase();
      return null;
    }
    const error = console.error;
    console.error = () => {};
    try {
      expect(() => render(<Orphan />)).toThrow(/DatabaseProvider/);
    } finally {
      console.error = error;
    }
  });
});

describe("server queries", () => {
  /** Answers server queries with two matching issues once `release()` is called. */
  function heldQueries(teamId: string) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const requests: QueryRequest[] = [];
    const query = async (request: QueryRequest): Promise<QueryResult> => {
      requests.push(request);
      await gate;
      const rows = [
        ["q1", teamId, "Bug: login", false, null, 100, null, null],
        ["q2", teamId, "Bug: logout", false, null, 101, null, null],
      ];
      const actions: SyncAction[] = rows.map((row) => ({ type: "upsert", model: "issue", id: row[0] as string, stamp: 1, row }));
      return { actions, covered: [], ids: rows.map((row) => row[0] as string), cursor: null, stamp: 1, tokens: [], planHash: "" };
    };
    return { query, requests, release };
  }

  const settle = () => {
    return act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  it("useLive reads a query: asks the server once, renders loading, then the complete result, then local changes", async () => {
    const teamId = generateId();
    const server = heldQueries(teamId);
    const db = createDatabaseClient({ schema: issuesSchema, network: false, query: server.query });
    db.$ingest("team", [[teamId, "Team"]]);
    function Search() {
      const text = useLive(() => {
        const results = db.issue.query({ where: { title: { startsWith: "Bug" } }, orderBy: ["title", "asc"], limit: 10 });
        return `${results.status}: ${results.all.map((issue) => issue.title).join(", ")}`;
      });
      return <p>{text}</p>;
    }
    const view = render(
      <DatabaseProvider db={db}>
        <Search />
      </DatabaseProvider>,
    );
    expect(view.container.textContent).toBe("loading: ");
    await settle();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({ model: "issue", limit: 10 });
    server.release();
    await settle();
    expect(view.container.textContent).toBe("complete: Bug: login, Bug: logout");
    act(() => {
      db.issue.get("q1")!.update({ title: "Fixed: login" });
    });
    expect(view.container.textContent).toBe("complete: Bug: logout");
    expect(server.requests).toHaveLength(1);
  });

  it("live() components read a query's status and rows", async () => {
    const teamId = generateId();
    const server = heldQueries(teamId);
    const db = createDatabaseClient({ schema: issuesSchema, network: false, query: server.query });
    db.$ingest("team", [[teamId, "Team"]]);
    const Search = live(function Search() {
      const results = db.issue.query({ where: { title: { startsWith: "Bug" } }, limit: 10 });
      if (results.isLoading) return <p>Searching…</p>;
      return <p>{results.count} found</p>;
    });
    const view = render(<Search />);
    expect(view.container.textContent).toBe("Searching…");
    server.release();
    await settle();
    expect(view.container.textContent).toBe("2 found");
    act(() => {
      db.issue.get("q1")!.update({ title: "Fixed: login" });
    });
    await settle();
    expect(view.container.textContent).toBe("1 found");
    expect(server.requests).toHaveLength(1);
  });
});

describe("read-only clients", () => {
  it("are accepted by DatabaseProvider, useDatabase() and useTransactionErrors()", async () => {
    const db = createDatabaseClient({ schema: issuesSchema, network: false, readOnly: true });
    const teamId = generateId();
    db.$ingest("team", [[teamId, "Team"]]);
    type ReadOnlyDb = ReadOnlyClientDb<IssuesSchema>;
    function TeamName() {
      const database = useDatabase<ReadOnlyDb>();
      useTransactionErrors(() => {});
      return <p>{useLive(() => database.team.get(teamId)?.name)}</p>;
    }
    const view = render(
      <DatabaseProvider db={db} ready={false}>
        <TeamName />
      </DatabaseProvider>,
    );
    expect(view.container.textContent).toBe("Team");
  });
});

describe("useTransactionErrors", () => {
  it("calls the latest listener for every rejected transaction until unmounted", async () => {
    const sent: WireTransaction[] = [];
    const db = createDatabaseClient({ schema: issuesSchema, transport: { send: (transactions) => void sent.push(...transactions) }, onTransactionError: () => {} });
    const teamId = generateId();
    db.$ingest("team", [[teamId, "Team"]]);
    const seen: string[] = [];
    function Toasts({ prefix }: { prefix: string }) {
      useTransactionErrors((rejection) => {
        seen.push(`${prefix} ${rejection.code}: ${rejection.message}`);
      });
      return null;
    }
    const reject = async (message: string) => {
      const sending = sent.length;
      db.team.get(teamId)!.update({ name: message });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(sent).toHaveLength(sending + 1);
      act(() => {
        db.$receive({ syncId: null, actions: [], rejected: [{ clientTransactionId: sent.at(-1)!.clientTransactionId, code: "Forbidden", message }] });
      });
    };
    const view = render(
      <DatabaseProvider db={db}>
        <Toasts prefix="first" />
      </DatabaseProvider>,
    );
    await reject("no rename");
    view.rerender(
      <DatabaseProvider db={db}>
        <Toasts prefix="second" />
      </DatabaseProvider>,
    );
    await reject("still no rename");
    expect(db.team.get(teamId)!.name).toBe("Team");
    view.unmount();
    await reject("after unmount");
    expect(seen).toEqual(["first Forbidden: no rename", "second Forbidden: still no rename"]);
  });
});

describe("relations to lazy models in a list", () => {
  it("one fetch for a list whose rows each read a relation, then the rows fill in", async () => {
    const calls: number[] = [];
    const db = createDatabaseClient({
      schema: issuesSchema,
      network: false,
      loader: async (loads) => {
        calls.push(loads.length);
        await new Promise((resolve) => setTimeout(resolve, 0));
        return { actions: loads.map((load) => ({ type: "upsert" as const, model: "comment", id: `c-${String(load.key)}`, stamp: 1, row: [`c-${String(load.key)}`, load.key, "hi"] })), covered: [], stamp: 1, tokens: [], planHash: "" };
      },
    });
    const teamId = generateId();
    db.$ingest("team", [[teamId, "Team"]]);
    db.$ingest("issue", Array.from({ length: 25 }, (_, i) => [`i${i}`, teamId, `Issue ${i}`, false, null, i, null, null]));

    const IssueRow = live(({ id }: { id: string }) => {
      const issue = db.issue.get(id)!;
      return <li>{issue.comments.isLoading ? "…" : `${issue.title}: ${issue.comments.count}`}</li>;
    });
    function List() {
      const issues = useLive(() => db.issue.all);
      return <ul>{issues.map((issue) => <IssueRow key={issue.id} id={issue.id} />)}</ul>;
    }
    const view = render(<DatabaseProvider db={db}><List /></DatabaseProvider>);
    await act(async () => {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls).toEqual([25]);
    expect(view.container.querySelectorAll("li")[3]!.textContent).toBe("Issue 3: 1");
  });
});

describe("useLive without dependencies", () => {
  it("re-runs with the current props on every render and still re-renders only when the result changes", () => {
    const { db, teamId } = makeDb();
    const other = generateId();
    db.$ingest("team", [[other, "Other"]]);
    let renders = 0;
    function TeamName({ id }: { id: string }) {
      renders++;
      return <p>{useLive(() => db.team.get(id)?.name)}</p>;
    }
    const view = render(<TeamName id={teamId} />);
    expect(view.container.textContent).toBe("Team");
    view.rerender(<TeamName id={other} />);
    expect(view.container.textContent).toBe("Other");
    const before = renders;
    act(() => void (db.team.get(teamId)!.name = "Not shown"));
    expect(renders).toBe(before);
    act(() => void (db.team.get(other)!.name = "Renamed"));
    expect(view.container.textContent).toBe("Renamed");
  });
});
