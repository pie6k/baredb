import fc from "fast-check";
import { NextRequest } from "next/server";
import { expect, it } from "vitest";
import { createDatabaseClient, type LoadResult, type SyncAction } from "@clientdb/client";
import { agencySchema, type AgencySchema } from "@clientdb/fixtures";
import { clientdbHandler, RuleInterpreter, type RowObject } from "@clientdb/server";
import { agencyPermissions } from "./agency";
import { ancestors, commandNames, commands, loadOracle, loadPartials, localRows, MODELS, tenant } from "./agencyCommands";
import { describePg, freshEngine } from "./pg";
import { buildWorld, worldShape } from "./world";

/**
 * The oracle property in socket-free mode: serverless engine (inline sequencing), HTTP-only clients
 * going through the Next.js route handlers; some clients skip syncs and fall behind.
 */
describePg("oracle property over HTTP pull (serverless, Next.js handlers)", () => {
  it(
    "pull clients converge to exactly what the rules allow and never receive invisible rows",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          worldShape,
          fc.array(fc.tuple(fc.constantFrom(...commandNames), fc.array(fc.nat(), { minLength: 6, maxLength: 6 }), fc.nat({ max: 7 })), { minLength: 3, maxLength: 8 }),
          async (shape, steps) => {
            const env = await freshEngine(agencySchema, agencyPermissions);
            await env.engine.stop();
            const engine = env.another(agencyPermissions);
            try {
              const world = buildWorld(shape);
              const order = ["clientOrg", "member", "memberPrivate", "team", "teamMembership", "project", "projectShare", "task", "taskWatcher", "comment", "attachment", "timeEntry", "timeRate"];
              await engine.systemWrite(order.flatMap((model) => world.rows[model]!.map((row) => ({ type: "create" as const, model, id: row.id as string, data: row }))), { tenant });
              await engine.sequenceNow();
              const route = clientdbHandler(engine, { anonymous: true, session: (request) => ({ viewer: request.headers.get("x-viewer") || null, tenant }) });
              const received: { viewerId: string | null; actions: SyncAction[] }[] = [];
              const clientFor = (viewerId: string | null) =>
                createDatabaseClient({
                  schema: agencySchema,
                  url: "http://app.test/api/sync",
                  syncOnFocus: false,
                  pushOnWrite: false,
                  fetch: async (input, init) => {
                    const request = new NextRequest(String(input), { ...(init as object), headers: { ...((init?.headers as Record<string, string>) ?? {}), "x-viewer": viewerId ?? "" } } as never);
                    const response = await (request.method === "GET" ? route.GET(request) : route.POST(request));
                    if (/\/(pull|bootstrap|partial)$/.test(request.nextUrl.pathname)) {
                      const text = await response.clone().text();
                      const actions: SyncAction[] = [];
                      if (request.nextUrl.pathname.endsWith("/partial")) actions.push(...(JSON.parse(text) as LoadResult).actions);
                      else
                        for (const line of text.trim().split("\n")) {
                          const m = JSON.parse(line);
                          if (m.type === "actions") actions.push(...m.actions);
                          if (m.type === "rows") for (const row of m.rows) actions.push({ type: "upsert", model: m.model, id: row[0], stamp: 0, row: row.slice(0, agencySchema.meta[m.model as keyof typeof agencySchema.meta].fieldNames.length) });
                        }
                      received.push({ viewerId, actions });
                    }
                    return response;
                  },
                });
              const viewers = [...world.memberIds, null].map((id) => ({ id, client: clientFor(id) }));
              await Promise.all(viewers.map((v) => v.client.$ready()));

              const check = async (label: string, full: boolean, synced: Set<string | null>) => {
                if (full) for (const viewer of viewers) if (synced.has(viewer.id)) await loadPartials(viewer.client);
                const data = await loadOracle(engine);
                const oracle = new RuleInterpreter(agencyPermissions, data);
                // The log delivers rows as of each action: a row readable then and not now must be taken away later in the window.
                const window = received.splice(0);
                for (const [index, { viewerId, actions }] of window.entries()) {
                  const later = [...actions, ...window.slice(index + 1).filter((entry) => entry.viewerId === viewerId).flatMap((entry) => entry.actions)];
                  for (const [position, action] of actions.entries()) {
                    if (action.type !== "upsert") continue;
                    const row = data.get(action.model, action.id);
                    if (!row || (await oracle.canRead(action.model, row, { id: viewerId }))) continue;
                    // Rows held through a parent leave with it: a later removal of an ancestor takes them away too.
                    const above = ancestors(action.model);
                    const takenAway = later.slice(position + 1).some((next) => (next.type === "delete" && (next.model === action.model ? next.id === action.id : above.has(next.model))) || (next.type === "tokens" && next.remove.length > 0) || next.type === "plan");
                    if (!takenAway) throw new Error(`[${label}] leak: ${action.model} ${action.id} to ${viewerId}`);
                  }
                }
                for (const viewer of viewers) {
                  if (!synced.has(viewer.id)) continue;
                  for (const model of MODELS) {
                    const lazy = agencySchema.meta[model as keyof typeof agencySchema.meta].load === "lazy";
                    const local = localRows(viewer.client as never, model);
                    const expected = new Map<string, RowObject>();
                    for (const row of data.all(model)) if (await oracle.canRead(model, row, { id: viewer.id })) expected.set(row.id as string, row);
                    for (const id of local.keys()) if (!expected.has(id)) throw new Error(`[${label}] ${viewer.id} holds invisible ${model} ${id}`);
                    if (lazy && !full) continue;
                    for (const [id, row] of expected) expect(local.get(id), `[${label}] ${model} ${id} for ${viewer.id}`).toEqual(row);
                  }
                }
              };

              await check("bootstrap", true, new Set(viewers.map((v) => v.id)));
              for (const [stepIndex, [name, seeds, skip]] of steps.entries()) {
                let i = 0;
                const pick = (n: number) => seeds[i++ % seeds.length]! % n;
                const label = (await commands[name]!({ engine, world, data: await loadOracle(engine), pick })) ?? `${name} (no-op)`;
                // Odd viewers sync only every third step (and one more is skipped at random), so they fall
                // behind across several changes to the same rows and catch up with compacted ranges.
                const synced = new Set<string | null>();
                for (const [index, viewer] of viewers.entries()) {
                  if (index % 8 === skip || (index % 2 === 1 && stepIndex % 3 !== 2)) continue;
                  await viewer.client.$sync();
                  synced.add(viewer.id);
                }
                await check(label, false, synced);
              }
              for (const viewer of viewers) await viewer.client.$sync();
              await check("final", true, new Set(viewers.map((v) => v.id)));
              for (const viewer of viewers) await viewer.client.$close();
            } finally {
              await env.close();
            }
          },
        ),
        { numRuns: Number(process.env.ORACLE_RUNS ?? 12), ...(process.env.ORACLE_SEED ? { seed: Number(process.env.ORACLE_SEED), path: process.env.ORACLE_PATH, endOnFailure: true } : {}) },
      );
    },
    600_000,
  );
});

export type { AgencySchema };
