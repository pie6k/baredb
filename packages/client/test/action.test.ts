import { afterEach, describe, expect, it } from "vitest";
import { createDatabaseClient, ReadOnlyError, type PersistDelta } from "@clientdb/client";
import { toRowArray, type StreamMessage, type WireTransaction } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const until = async (predicate: () => boolean, timeoutMs = 2000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

/**
 * A sync server holding one issue. Each request reads the server's state when it starts (like a database
 * snapshot), then waits while `hold()` holds answers. Pull bodies are recorded.
 */
function issueServer() {
  const state = { title: "Old", stamp: 1, syncId: 1, failingWith: null as number | null };
  const pulls: { transactions: readonly WireTransaction[] }[] = [];
  let gate: Promise<void> | null = null;

  const issueRow = () => {
    return toRowArray(issuesSchema.meta.issue, { id: "i1", teamId: "t1", title: state.title, hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null });
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/pull")) pulls.push(JSON.parse(String(init?.body)) as { transactions: readonly WireTransaction[] });
    if (state.failingWith !== null) return new Response("down", { status: state.failingWith });
    const row = issueRow();
    const stamp = state.stamp;
    const syncId = String(state.syncId);
    const meta: StreamMessage = { type: "meta", syncId, tokens: [], planHash: "", schema: issuesSchema.id, compatibility: "current", viewer: { model: "user", id: "alice" }, claims: {}, readOnly: false, limits: { loads: 1000, forceSyncIds: 100, bodyBytes: 16777216 } };
    if (gate) await gate;
    const lines: StreamMessage[] = path.endsWith("/bootstrap")
      ? [meta, { type: "rows", model: "issue", rows: [[...row, stamp]] }, { type: "end", syncId }]
      : [meta, { type: "actions", actions: [{ type: "upsert", model: "issue", id: "i1", stamp, row }] }, { type: "end", syncId, confirmed: [], rejected: [] }];
    return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  };

  return {
    state,
    pulls,
    fetch,
    /** A write committed on the server (by another client, or by the app's backend). */
    write(title: string) {
      state.title = title;
      state.stamp++;
      state.syncId++;
    },
    hold() {
      let release!: () => void;
      gate = new Promise((resolve) => (release = resolve));
      return () => {
        gate = null;
        release();
      };
    },
  };
}

type Server = ReturnType<typeof issueServer>;

function clientOptions(server: Server, onError: (error: Error) => void = () => {}) {
  return {
    schema: issuesSchema,
    url: "https://app.test/api/sync",
    fetch: server.fetch,
    focusTarget: new EventTarget(),
    syncIntervalMs: false as const,
    reconnect: { minDelayMs: 5, maxDelayMs: 10 },
    onError,
  };
}

function startClient(server: Server, onError?: (error: Error) => void) {
  const db = createDatabaseClient(clientOptions(server, onError));
  cleanups.push(() => db.$close());
  return db;
}

async function ready(options: { readonly onError?: (error: Error) => void } = {}) {
  const server = issueServer();
  const db = startClient(server, options.onError);
  await db.$ready();
  return { server, db, issue: db.issue.get("i1")! };
}

describe("$sync()", () => {
  it("waits for a pull that started after the call when one is in flight", async () => {
    const { server, db, issue } = await ready();
    const release = server.hold();
    const earlier = db.$sync();
    await until(() => server.pulls.length === 1);
    server.write("New");
    const later = db.$sync();
    release();
    await later;
    expect(issue.title).toBe("New");
    await earlier;
  });

  it("calls made while a pull is in flight share the next pull", async () => {
    const { server, db } = await ready();
    const before = server.pulls.length;
    const release = server.hold();
    const first = db.$sync();
    await until(() => server.pulls.length === before + 1);
    const queued = [db.$sync(), db.$sync(), db.$sync()];
    release();
    await Promise.all([first, ...queued]);
    expect(server.pulls.length).toBe(before + 2);
  });

  it("rejects when its pull fails", async () => {
    const { server, db } = await ready();
    server.state.failingWith = 503;
    await expect(db.$sync()).rejects.toThrow(/503/);
    expect(db.$status).toBe("offline");
  });
});

describe("$action", () => {
  it("resolves with fn's result once a sync that started after fn returned is on the device", async () => {
    const { server, db, issue } = await ready();
    const release = server.hold();
    void db.$sync();
    await until(() => server.pulls.length === 1);
    const action = db.$action(async () => {
      server.write("From the backend");
      return { refundId: "re_1" };
    });
    release();
    expect(await action).toEqual({ refundId: "re_1" });
    expect(issue.title).toBe("From the backend");
  });

  it("rejects with fn's error, without syncing", async () => {
    const { server, db } = await ready();
    const before = server.pulls.length;
    await expect(
      db.$action(() => {
        throw new Error("card declined");
      }),
    ).rejects.toThrow("card declined");
    expect(server.pulls.length).toBe(before);
  });

  it("resolves when only the following sync fails, reports it, and gets the data on a later retry", async () => {
    const errors: Error[] = [];
    const { server, db, issue } = await ready({ onError: (error) => errors.push(error) });
    server.state.failingWith = 503;
    const result = await db.$action(async () => {
      server.write("Committed");
      return "ok";
    });
    expect(result).toBe("ok");
    expect(errors.map((error) => error.message)).toEqual([expect.stringMatching(/503/)]);
    expect(db.$status).toBe("offline");
    server.state.failingWith = null;
    await until(() => issue.title === "Committed");
    expect(db.$status).toBe("online");
  });
});

describe("$action optimistic previews", () => {
  it("show at once, on this device only: never sent, stored, counted as pending or undoable", async () => {
    const { server, db, issue } = await ready();
    const persisted: PersistDelta[] = [];
    db.$view.onPersist((delta) => persisted.push(delta));
    let finish!: () => void;
    const action = db.$action(
      () => {
        return new Promise<void>((resolve) => (finish = resolve));
      },
      {
        optimistic: () => {
          issue.update({ title: "Preview" });
          db.issue.create({ id: "i2", teamId: "t1", title: "Previewed issue" });
        },
      },
    );
    expect(issue.title).toBe("Preview");
    expect(db.issue.all.map((row) => row.title)).toEqual(["Preview", "Previewed issue"]);
    expect(db.$pendingCount).toBe(0);
    expect(db.$canUndo).toBe(false);
    expect(db.$undo()).toBeNull();
    expect(db.$view.unconfirmed()).toEqual([]);
    expect(db.$view.snapshot().map((row) => row.row?.[2])).toEqual(["Old"]);

    server.write("Synced");
    finish();
    await action;
    expect(issue.title).toBe("Synced");
    expect(db.issue.all.map((row) => row.id)).toEqual(["i1"]);
    expect(server.pulls.every((pull) => pull.transactions.length === 0)).toBe(true);
    expect(persisted.flatMap((delta) => delta.rows).every((row) => row.id === "i1" && row.row?.[2] === "Synced")).toBe(true);
  });

  it("are rolled back when fn fails, and collections update", async () => {
    const { db, issue } = await ready();
    const counts: number[] = [];
    const stop = db.$effect(() => {
      counts.push(db.issue.count);
    });
    await expect(
      db.$action(
        async () => {
          throw new Error("declined");
        },
        {
          optimistic: () => {
            issue.update({ title: "Preview" });
            db.issue.create({ id: "i2", teamId: "t1", title: "Previewed issue" });
          },
        },
      ),
    ).rejects.toThrow("declined");
    stop();
    expect(issue.title).toBe("Old");
    expect(counts).toEqual([1, 2, 1]);
  });

  it("leave the row's unsaved draft alone", async () => {
    const { db, issue } = await ready();
    issue.set({ hidden: true });
    await db.$action(async () => {}, {
      optimistic: () => {
        issue.update({ title: "Preview" });
      },
    });
    expect(issue.isDirty).toBe(true);
    expect(issue.dirtyFields).toEqual(["hidden"]);
    expect(issue.title).toBe("Old");
  });

  it("stay until a later sync succeeds when the one after fn fails", async () => {
    const { server, db, issue } = await ready();
    server.state.failingWith = 503;
    await db.$action(
      async () => {
        server.write("Real");
      },
      {
        optimistic: () => {
          issue.update({ title: "Preview" });
        },
      },
    );
    expect(issue.title).toBe("Preview");
    server.state.failingWith = null;
    await until(() => issue.title === "Real");
  });

  it.each([
    { status: 401, syncStatus: "offline" },
    { status: 409, syncStatus: "outdated" },
  ])("are removed when syncing stops ($status): no later sync would remove them", async ({ status, syncStatus }) => {
    const { server, db, issue } = await ready();
    server.state.failingWith = status;
    await db.$action(async () => {}, {
      optimistic: () => {
        issue.update({ title: "Preview" });
      },
    });
    await until(() => issue.title === "Old");
    expect(db.$status).toBe(syncStatus);
  });

  it("work on read-only clients through the callback's argument", async () => {
    const server = issueServer();
    const db = createDatabaseClient({ ...clientOptions(server), readOnly: true });
    cleanups.push(() => db.$close());
    await db.$ready();
    const issue = db.issue.get("i1")!;
    let finish!: () => void;
    const action = db.$action(
      () => {
        return new Promise<void>((resolve) => (finish = resolve));
      },
      {
        optimistic: (writable) => {
          writable.issue.get("i1")!.update({ title: "Preview" });
        },
      },
    );
    expect(issue.title).toBe("Preview");
    expect(() => (db as unknown as { issue: { create(data: object): void } }).issue.create({ teamId: "t1", title: "x" })).toThrow(ReadOnlyError);
    server.write("Synced");
    finish();
    await action;
    expect(issue.title).toBe("Synced");
  });

  it("without a network, are removed once fn resolved", async () => {
    const db = createDatabaseClient({ schema: issuesSchema, network: false });
    db.$ingest("issue", [[...toRowArray(issuesSchema.meta.issue, { id: "i1", teamId: "t1", title: "Old", hidden: false, assigneeId: null, updatedAt: 1, archivedAt: null, archivedBy: null }), 1, null]]);
    const issue = db.issue.get("i1")!;
    const action = db.$action(async () => "done", {
      optimistic: () => {
        issue.update({ title: "Preview" });
      },
    });
    expect(issue.title).toBe("Preview");
    expect(await action).toBe("done");
    expect(issue.title).toBe("Old");
  });
});
