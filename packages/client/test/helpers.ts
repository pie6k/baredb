import { createDatabaseClient, type DatabaseClientOptions, type ModelsOption, type Reactivity, type SyncPacket } from "@clientdb/client";
import { LoopbackServer, type LoopbackOptions } from "@clientdb/client/testing";
import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { signals } from "@clientdb/client";
import { mobxReactivity } from "@clientdb/mobx";
import * as mobx from "mobx";

/** The suite runs once per reactivity backend (see vitest.config.ts projects). */
export const testReactivity: Reactivity = process.env.CLIENTDB_REACTIVITY === "mobx" ? mobxReactivity(mobx) : signals;

export const ids = {
  alice: generateId(),
  bob: generateId(),
  teamA: generateId(),
  teamB: generateId(),
};

export function seedIssues(server: LoopbackServer, issueCount = 3) {
  const users = server.seed("user", [
    { id: ids.alice, name: "Alice" },
    { id: ids.bob, name: "Bob" },
  ]);
  const teams = server.seed("team", [
    { id: ids.teamA, name: "A" },
    { id: ids.teamB, name: "B" },
  ]);
  const issueRows = Array.from({ length: issueCount }, (_, i) => ({
    id: generateId(),
    teamId: ids.teamA,
    title: `Issue ${i}`,
    hidden: false,
    assigneeId: i === 0 ? ids.alice : null,
    updatedAt: 1000 + i,
    archivedAt: null,
    archivedBy: null,
  }));
  const issues = server.seed("issue", issueRows);
  return { users, teams, issues, issueRows };
}

export function setup(options: { loopback?: LoopbackOptions; reactivity?: Reactivity; issueCount?: number; client?: Partial<Omit<DatabaseClientOptions<IssuesSchema, ModelsOption<IssuesSchema>>, "readOnly">> } = {}) {
  const server = new LoopbackServer(issuesSchema, options.loopback);
  const seeded = seedIssues(server, options.issueCount);
  const makeClient = (viewerId: string = ids.alice) => {
    let receive: (packet: SyncPacket) => void = () => {};
    const transport = server.connect((packet) => receive(packet));
    const db = createDatabaseClient({ schema: issuesSchema, transport, reactivity: options.reactivity ?? testReactivity, ...options.client });
    db.$view.setSession({ viewer: { model: "user", id: viewerId }, claims: {}, readOnly: false });
    receive = (packet) => db.$receive(packet);
    for (const model of ["user", "team", "teamMember", "issue", "comment"] as const) db.$ingest(model, server.snapshot(model));
    return db;
  };
  return { server, seeded, makeClient, db: makeClient() };
}

export const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
