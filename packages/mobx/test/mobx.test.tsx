// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { observer } from "mobx-react-lite";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabaseClient, type QueryRequest, type QueryResult, type SyncAction } from "@clientdb/client";
import { type StreamMessage } from "@clientdb/core";
import { issuesSchema, staffClaim } from "@clientdb/fixtures";
import { computed, mobxReactivity } from "@clientdb/mobx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const issueRow = (id: string, title: string) => [id, "t1", title, false, null, 1, null, null];

function localDb(options: { readonly query?: (request: QueryRequest) => Promise<QueryResult> } = {}) {
  const db = createDatabaseClient({ schema: issuesSchema, network: false, reactivity: mobxReactivity(), ...options });
  db.$ingest("team", [["t1", "Core"]]);
  db.$ingest("issue", [issueRow("i1", "First"), issueRow("i2", "Second")]);
  return db;
}

/** Answers server queries with two matching issues once `release()` is called. */
function heldQueries() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const requests: QueryRequest[] = [];
  const query = async (request: QueryRequest): Promise<QueryResult> => {
    requests.push(request);
    await gate;
    const rows = [issueRow("q1", "Bug: login"), issueRow("q2", "Bug: logout")];
    const actions: SyncAction[] = rows.map((row) => ({ type: "upsert", model: "issue", id: row[0] as string, stamp: 1, row }));
    return { actions, covered: [], ids: rows.map((row) => row[0] as string), cursor: null, stamp: 1, tokens: [], planHash: "" };
  };
  return { query, requests, release };
}

describe("observer() with mobxReactivity", () => {
  it("re-renders only the component whose entity field changed", () => {
    const db = localDb();
    const renders: Record<string, number> = {};
    const Title = observer(function Title({ id }: { id: string }) {
      renders[id] = (renders[id] ?? 0) + 1;
      return <li>{db.issue.get(id)?.title}</li>;
    });
    const view = render(
      <ul>
        <Title id="i1" />
        <Title id="i2" />
      </ul>,
    );
    act(() => {
      db.issue.get("i1")!.update({ title: "Renamed" });
    });
    expect(view.container.textContent).toBe("RenamedSecond");
    expect(renders).toEqual({ i1: 2, i2: 1 });
  });

  it("asks the server when a query is read, and renders loading, then the complete result", async () => {
    const server = heldQueries();
    const db = localDb({ query: server.query });
    const Search = observer(function Search() {
      const results = db.issue.query({ where: { title: { startsWith: "Bug" } }, orderBy: ["title", "asc"], limit: 10 });
      return (
        <p>
          {results.status}: {results.all.map((issue) => issue.title).join(", ")}
        </p>
      );
    });
    const view = render(<Search />);
    expect(view.container.textContent).toBe("loading: ");
    await act(async () => {
      await Promise.resolve();
    });
    expect(server.requests).toHaveLength(1);
    await act(async () => {
      server.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(view.container.textContent).toBe("complete: Bug: login, Bug: logout");
    act(() => {
      db.issue.get("q2")!.update({ title: "Fixed: logout" });
    });
    expect(view.container.textContent).toBe("complete: Bug: login");
  });

  it("re-renders when the session the server verified changes", () => {
    const db = localDb();
    const Badge = observer(function Badge() {
      return <span>{`${db.$viewerId ?? "anonymous"} ${db.$session.claim(staffClaim) ? "staff" : "customer"} ${db.$session.readOnly ? "read-only" : "writable"}`}</span>;
    });
    const view = render(<Badge />);
    expect(view.container.textContent).toBe("anonymous customer writable");
    act(() => {
      db.$view.setSession({ viewer: { model: "user", id: "u1" }, claims: { staff: true }, readOnly: true });
    });
    expect(view.container.textContent).toBe("u1 staff read-only");
  });

  it("re-renders on $status changes", async () => {
    const fetch: typeof globalThis.fetch = async () => {
      const lines: StreamMessage[] = [
        { type: "meta", syncId: "1", tokens: [], planHash: "", schema: issuesSchema.id, compatibility: "current", viewer: null, claims: {}, readOnly: true, limits: { loads: 1000, forceSyncIds: 100, bodyBytes: 16777216 } },
        { type: "end", syncId: "1" },
      ];
      return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    };
    const db = createDatabaseClient({ schema: issuesSchema, url: "https://app.test/api/sync", fetch, focusTarget: new EventTarget(), syncIntervalMs: false, reactivity: mobxReactivity() });
    cleanups.push(() => db.$close());
    const Status = observer(function Status() {
      return <span>{db.$status}</span>;
    });
    const view = render(<Status />);
    await act(async () => {
      await db.$ready();
    });
    expect(view.container.textContent).toBe("online");
  });

  it("reaction() reports changes without re-running, keeps its reads observed, and rethrows what it tracks", () => {
    const reactivity = mobxReactivity();
    const events: string[] = [];
    const atom = reactivity.atom("title", { onObserved: () => events.push("observed"), onUnobserved: () => events.push("unobserved") });
    let invalidations = 0;
    const reaction = reactivity.reaction(() => {
      invalidations++;
    });
    expect(
      reaction.track(() => {
        atom.report();
        return "rendered";
      }),
    ).toBe("rendered");
    atom.changed();
    expect(invalidations).toBe(1);
    expect(events).toEqual(["observed"]);
    expect(() =>
      reaction.track(() => {
        atom.report();
        throw new Error("render failed");
      }),
    ).toThrow("render failed");
    expect(events).toEqual(["observed"]);
    reaction.dispose();
    expect(events).toEqual(["observed", "unobserved"]);
  });

  it("computed() derives values that follow the client's data", () => {
    const db = localDb();
    const visibleCount = computed(() => {
      return db.issue.where({ hidden: false }).count;
    });
    const Count = observer(function Count() {
      return <span>{visibleCount.get()}</span>;
    });
    const view = render(<Count />);
    expect(view.container.textContent).toBe("2");
    act(() => {
      db.issue.get("i1")!.update({ hidden: true });
    });
    expect(view.container.textContent).toBe("1");
  });
});
