import type { Connection } from "./engine";
import type { LogEntry } from "./drain";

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
 * Live connections by what makes a log entry reach them: the tokens and edge keys of a row action, the viewer of a
 * tokens action, the client id of a confirmation. Publishing visits only those, not every connection of the tenant.
 *
 * A connection is indexed under the tokens it holds and those a published tokens action will give it before the
 * action is delivered (a later entry naming a new token must reach it). Until its tokens are known (while it
 * connects), it receives every entry of its tenant.
 */
export class FanoutIndex {
  private readonly tenants = new Map<string, Set<Connection>>();
  private readonly unrouted = new Map<string, Set<Connection>>();
  private readonly byToken = new Map<string, Set<Connection>>();
  private readonly byViewer = new Map<string, Set<Connection>>();
  private readonly byClient = new Map<string, Set<Connection>>();
  private readonly all = new Set<Connection>();

  add(connection: Connection) {
    const tenantId = connection.tenantId;
    this.all.add(connection);
    addTo(this.tenants, tenantId, connection);
    addTo(this.unrouted, tenantId, connection);
    if (connection.viewerId !== null) addTo(this.byViewer, key(tenantId, connection.viewerId), connection);
    for (const clientId of connection.clientIds) addTo(this.byClient, key(tenantId, clientId), connection);
  }

  remove(connection: Connection) {
    const tenantId = connection.tenantId;
    this.all.delete(connection);
    removeFrom(this.tenants, tenantId, connection);
    removeFrom(this.unrouted, tenantId, connection);
    if (connection.viewerId !== null) removeFrom(this.byViewer, key(tenantId, connection.viewerId), connection);
    for (const clientId of connection.clientIds) removeFrom(this.byClient, key(tenantId, clientId), connection);
    for (const token of connection.indexed) removeFrom(this.byToken, key(tenantId, token), connection);
    connection.indexed.clear();
  }

  /** The connection's tokens are known: from now on it receives the entries that may reach them only. */
  routed(connection: Connection) {
    removeFrom(this.unrouted, connection.tenantId, connection);
  }

  route(connection: Connection, token: string) {
    if (connection.indexed.has(token)) return;
    connection.indexed.add(token);
    addTo(this.byToken, key(connection.tenantId, token), connection);
  }

  unroute(connection: Connection, token: string) {
    if (!connection.indexed.delete(token)) return;
    removeFrom(this.byToken, key(connection.tenantId, token), connection);
  }

  addClientId(connection: Connection, clientId: string) {
    addTo(this.byClient, key(connection.tenantId, clientId), connection);
  }

  viewerConnections(tenantId: string, viewerId: string): Iterable<Connection> {
    return this.byViewer.get(key(tenantId, viewerId)) ?? [];
  }

  /** Every connection the entry may reach: a superset, each delivery decides for its connection. */
  recipients(entry: LogEntry, into: Set<Connection>) {
    const action = entry.action;
    if (entry.tenantId === "*") {
      for (const connection of this.all) into.add(connection);
      return;
    }
    const tenantId = entry.tenantId;
    const reach = (index: Map<string, Set<Connection>>, name: string) => {
      const set = index.get(key(tenantId, name));
      if (set) for (const connection of set) into.add(connection);
    };
    for (const connection of this.unrouted.get(tenantId) ?? []) into.add(connection);
    switch (action.kind) {
      case "plan":
        for (const connection of this.tenants.get(tenantId) ?? []) into.add(connection);
        return;
      case "confirm":
        reach(this.byClient, action.clientId);
        return;
      case "tokens":
        reach(this.byViewer, action.viewer);
        return;
      case "invalidate":
        if (action.tokens === null) for (const connection of this.tenants.get(tenantId) ?? []) into.add(connection);
        else for (const token of action.tokens) reach(this.byToken, token);
        return;
      case "row":
        for (const token of action.tokens) reach(this.byToken, token);
        for (const token of action.edgeKeys) reach(this.byToken, token);
    }
  }
}
