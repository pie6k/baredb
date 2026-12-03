import fc from "fast-check";
import { expect, it } from "vitest";
import type { SyncPacket } from "@clientdb/client";
import { agencySchema } from "@clientdb/fixtures";
import { connectClient, RuleInterpreter, type Connection, type RowObject } from "@clientdb/server";
import { commandNames, commands, loadOracle, loadPartials, localRows, MODELS, tenant, type Viewer } from "./agencyCommands";
import { agencyPermissions } from "./agency";
import { describePg, freshEngine } from "./pg";
import { buildWorld, worldShape } from "./world";

/** The models a model reads through (its foreign keys, transitively). */
function ancestors(model: string): Set<string> {
  const out = new Set<string>();
  const visit = (name: string) => {
    for (const relation of Object.values(agencySchema.meta[name as keyof typeof agencySchema.meta].forward)) {
      if (out.has(relation.target)) continue;
      out.add(relation.target);
      visit(relation.target);
    }
  };
  visit(model);
  return out;
}

describePg("oracle property: every client sees exactly what the rules allow, and nothing leaks", () => {
  it(
    "random agency worlds × random permission-relevant writes",
    async () => {
      await fc.assert(
        fc.asyncProperty(worldShape, fc.array(fc.tuple(fc.constantFrom(...commandNames), fc.array(fc.nat(), { minLength: 6, maxLength: 6 }), fc.nat({ max: 9 })), { minLength: 3, maxLength: 8 }), async (shape, steps) => {
          const deliveries: { connection: Connection; packet: SyncPacket }[] = [];
          const env = await freshEngine(agencySchema, agencyPermissions, { onDeliver: (connection, packet) => deliveries.push({ connection, packet }) });
          try {
            const { engine } = env;
            const world = buildWorld(shape);
            const order = ["clientOrg", "member", "memberPrivate", "team", "teamMembership", "project", "projectShare", "task", "taskWatcher", "comment", "attachment", "timeEntry", "timeRate"];
            await engine.systemWrite(order.flatMap((model) => world.rows[model]!.map((row) => ({ type: "create" as const, model, id: row.id as string, data: row }))), { tenant });
            await engine.idle();

            const viewers: Viewer[] = [];
            for (const id of [...world.memberIds, null]) {
              viewers.push({ id, client: await connectClient(engine, { schema: agencySchema, tenant: tenant, viewer: id }), online: true });
            }
            const connectionViewer = new Map<Connection, string | null>();
            const refreshConnections = () => {
              for (const v of viewers) connectionViewer.set(v.client.connection, v.id);
            };
            refreshConnections();

            const check = async (label: string, full: boolean, leaksOnly = false) => {
              await engine.idle();
              const data = await loadOracle(engine);
              const oracle = new RuleInterpreter(agencyPermissions, data);
              // No leaks: every delivered row payload is visible to its recipient now, unless an action delivered after it
              // takes it away again (its delete, a lost token, a new plan, or a change of a row it reads through).
              const byConnection = new Map<Connection, SyncPacket["actions"][number][]>();
              for (const { connection, packet } of deliveries.splice(0)) {
                const actions = byConnection.get(connection) ?? [];
                actions.push(...packet.actions);
                byConnection.set(connection, actions);
              }
              for (const [connection, actions] of byConnection) {
                const viewerId = connectionViewer.get(connection) ?? null;
                for (const [position, action] of actions.entries()) {
                  if (action.type !== "upsert") continue;
                  const row = data.get(action.model, action.id);
                  if (!row || (await oracle.canRead(action.model, row, { id: viewerId }))) continue;
                  const above = ancestors(action.model);
                  const takenAway = actions.slice(position + 1).some((next) => {
                    if (next.type === "tokens") return next.remove.length > 0;
                    if (next.type === "plan") return true;
                    if (next.type !== "upsert" && next.type !== "delete") return false;
                    return (next.model === action.model && next.id === action.id) || above.has(next.model);
                  });
                  if (!takenAway) throw new Error(`[${label}] leak: ${action.model} ${action.id} delivered to ${viewerId}; delivered ${JSON.stringify(action.row)}; now ${JSON.stringify(row)}`);
                }
              }
              if (leaksOnly) return;
              for (const viewer of viewers) {
                if (!viewer.online) continue;
                if (full) await loadPartials(viewer.client.db);
                await engine.idle();
                for (const model of MODELS) {
                  const meta = agencySchema.meta[model as keyof typeof agencySchema.meta];
                  const lazy = meta.load === "lazy";
                  const local = localRows(viewer.client.db, model);
                  const expected = new Map<string, RowObject>();
                  for (const row of data.all(model)) if (await oracle.canRead(model, row, { id: viewer.id })) expected.set(row.id as string, row);
                  for (const id of local.keys()) {
                    if (!expected.has(id)) throw new Error(`[${label}] viewer ${viewer.id} holds invisible ${model} ${id}`);
                  }
                  if (lazy && !full) continue;
                  for (const [id, row] of expected) {
                    const mine = local.get(id);
                    if (!mine) throw new Error(`[${label}] viewer ${viewer.id} is missing ${model} ${id}`);
                    expect(mine, `[${label}] ${model} ${id} for ${viewer.id}`).toEqual(row);
                  }
                }
              }
            };

            await check("bootstrap", true);
            for (const [name, seeds, offline] of steps) {
              // Occasionally take a viewer offline and bring another back (catch-up path).
              const target = viewers[offline % viewers.length]!;
              if (offline < 2 && target.online && target.id !== null) {
                target.client.disconnect();
                target.online = false;
              } else if (!target.online) {
                await target.client.reconnect();
                target.online = true;
                refreshConnections();
                await check(`reconnect before ${name}`, false, true);
              }
              let i = 0;
              const pick = (n: number) => seeds[i++ % seeds.length]! % n;
              const data = await loadOracle(engine);
              const label = (await commands[name]!({ engine, world, data, pick })) ?? `${name} (no-op)`;
              await check(label, false);
            }
            for (const viewer of viewers) {
              if (!viewer.online) {
                await viewer.client.reconnect();
                viewer.online = true;
              }
            }
            refreshConnections();
            await check("final", true);
          } finally {
            await env.close();
          }
        }),
        { timeout: 30_000, numRuns: Number(process.env.ORACLE_RUNS ?? 12), ...(process.env.ORACLE_SEED ? { seed: Number(process.env.ORACLE_SEED), path: process.env.ORACLE_PATH, endOnFailure: true } : {}) },
      );
    },
    600_000,
  );
});
