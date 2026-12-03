import type { AnySchema } from "@clientdb/schema";
import type { SyncAction, SyncPacket } from "@clientdb/core";
import { projectFor, type Connection, type LogBatch } from "./engine";

const key = (tenantId: string, name: string) => `${tenantId}\u0000${name}`;

function addTo(index: Map<string, Set<Connection>>, name: string, connection: Connection) {
  const set = index.get(name);
  if (set) set.add(connection);
  else index.set(name, new Set([connection]));
}

function removeFrom(index: Map<string, Set<Connection>>, name: string, connection: Connection) {
  const set = index.get(name);
  if (!set) return;
  set.delete(connection);
  if (set.size === 0) index.delete(name);
}

/**
 * Live connections by what makes a log batch reach them: the groups of its rows, its viewer's group changes, its
 * client id (confirmations). Publishing a batch visits only those, not every connection of the tenant.
 *
 * A connection is indexed under the groups it holds and those a published group change will give it before the
 * change is delivered (a later batch with rows of the new group must reach it). Until its groups are known
 * (while it connects), it receives every batch of its tenant.
 */
export class FanoutIndex {
  private readonly tenants = new Map<string, Set<Connection>>();
  private readonly unrouted = new Map<string, Set<Connection>>();
  private readonly byGroup = new Map<string, Set<Connection>>();
  private readonly byViewer = new Map<string, Set<Connection>>();
  private readonly byClient = new Map<string, Set<Connection>>();

  add(connection: Connection) {
    const tenantId = connection.tenantId;
    addTo(this.tenants, tenantId, connection);
    addTo(this.unrouted, tenantId, connection);
    if (connection.viewerId !== null) addTo(this.byViewer, key(tenantId, connection.viewerId), connection);
    for (const clientId of connection.clientIds) addTo(this.byClient, key(tenantId, clientId), connection);
  }

  remove(connection: Connection) {
    const tenantId = connection.tenantId;
    removeFrom(this.tenants, tenantId, connection);
    removeFrom(this.unrouted, tenantId, connection);
    if (connection.viewerId !== null) removeFrom(this.byViewer, key(tenantId, connection.viewerId), connection);
    for (const clientId of connection.clientIds) removeFrom(this.byClient, key(tenantId, clientId), connection);
    for (const group of connection.indexed) removeFrom(this.byGroup, key(tenantId, group), connection);
    connection.indexed.clear();
  }

  /** The connection's groups are known: from now on it receives the batches of its groups only. */
  routed(connection: Connection) {
    removeFrom(this.unrouted, connection.tenantId, connection);
  }

  route(connection: Connection, group: string) {
    if (connection.indexed.has(group)) return;
    connection.indexed.add(group);
    addTo(this.byGroup, key(connection.tenantId, group), connection);
  }

  unroute(connection: Connection, group: string) {
    if (!connection.indexed.delete(group)) return;
    removeFrom(this.byGroup, key(connection.tenantId, group), connection);
  }

  addClientId(connection: Connection, clientId: string) {
    addTo(this.byClient, key(connection.tenantId, clientId), connection);
  }

  viewerConnections(tenantId: string, viewerId: string): Iterable<Connection> {
    return this.byViewer.get(key(tenantId, viewerId)) ?? [];
  }

  /** Every connection the batch may reach: a superset, each delivery projects the batch for its connection. */
  recipients(batch: LogBatch): Set<Connection> {
    const tenantId = batch.tenantId;
    if (batch.actions.some((action) => action.kind === "invalidate")) return new Set(this.tenants.get(tenantId));
    const out = new Set<Connection>(this.unrouted.get(tenantId));
    const reach = (index: Map<string, Set<Connection>>, name: string) => {
      const set = index.get(key(tenantId, name));
      if (set) for (const connection of set) out.add(connection);
    };
    for (const action of batch.actions) {
      if (action.kind === "groups") reach(this.byViewer, action.viewerId);
      else if (action.kind === "row") {
        // A deny group alone never makes a row visible.
        for (const group of action.groups) if (group.charCodeAt(0) !== 33) reach(this.byGroup, group);
        for (const group of action.oldGroups) if (group.charCodeAt(0) !== 33) reach(this.byGroup, group);
      }
    }
    if (batch.clientId !== null) reach(this.byClient, batch.clientId);
    return out;
  }
}

/**
 * A batch's row actions as each connection sees them, computed once per distinct answer: what a connection sees
 * depends only on which of the batch's groups it holds, so connections holding the same ones share the projected
 * actions, and the packet when nothing else goes with them (the WebSocket transport serializes it once).
 */
export class BatchProjection {
  private readonly relevant: string[];
  private readonly cache = new Map<string, { readonly actions: SyncAction[]; packet: SyncPacket | null }>();

  constructor(
    private readonly schema: AnySchema,
    private readonly batch: LogBatch,
    readonly position: string,
  ) {
    const groups = new Set<string>();
    const add = (group: string) => groups.add(group.charCodeAt(0) === 33 ? group.slice(1) : group);
    for (const action of batch.actions) {
      if (action.kind !== "row") continue;
      for (const group of action.groups) add(group);
      for (const group of action.oldGroups) add(group);
      for (const group of Object.keys(action.fieldReaders ?? {})) add(group);
    }
    this.relevant = [...groups];
  }

  private entry(groups: ReadonlySet<string>) {
    let signature = "";
    for (const group of this.relevant) signature += groups.has(group) ? "1" : "0";
    let entry = this.cache.get(signature);
    if (!entry) {
      const actions: SyncAction[] = [];
      for (const action of this.batch.actions) {
        const projected = projectFor(this.schema, action, groups);
        if (projected) actions.push(projected);
      }
      entry = { actions, packet: null };
      this.cache.set(signature, entry);
    }
    return entry;
  }

  /** The row actions a connection holding `groups` receives. */
  actions(groups: ReadonlySet<string>): readonly SyncAction[] {
    return this.entry(groups).actions;
  }

  /** The packet of a connection that receives only the row actions (no group change, nothing of its own). */
  packet(groups: ReadonlySet<string>): SyncPacket {
    const entry = this.entry(groups);
    entry.packet ??= { syncId: this.position, actions: entry.actions, confirmed: [] };
    return entry.packet;
  }
}
