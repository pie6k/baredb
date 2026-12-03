import type { AccessPlan, Route, Watch } from "./compile";
import type { Permissions } from "./ir";
import { RuleInterpreter, type DataAccess, type RowObject } from "./interpret";

const NO_VIEWER = { id: null };

export function groupKey(kind: string, anchor: string): string {
  return `${kind}|${anchor}`;
}

const DENY = 33; /* ! */

/**
 * Which groups read which restricted fields of a row: `{ group: [field, …] }`, a deny group as `!group`. Keyed
 * by group, so the rows whose fields newly granted groups reveal are found through an index.
 */
export type FieldReaders = Readonly<Record<string, readonly string[]>>;

/** Where a row is routed: its groups (deny groups as `!group`) and the readers of its restricted fields. */
export interface Routing {
  readonly groups: readonly string[];
  readonly fieldReaders: FieldReaders;
}

/** The routing of rows created before they are routed, and of rows of models clients never receive. */
export const UNROUTED: Routing = { groups: [], fieldReaders: {} };

/** Whether two sorted lists hold the same entries. */
export function sameGroups(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((group, index) => group === right[index]);
}

/** Whether two routings (as `Router.route` returns them: sorted) are the same. */
export function sameRouting(left: Routing, right: Routing): boolean {
  if (!sameGroups(left.groups, right.groups)) return false;
  const readers = Object.keys(left.fieldReaders);
  if (readers.length !== Object.keys(right.fieldReaders).length) return false;
  return readers.every((group) => {
    const fields = right.fieldReaders[group];
    return fields !== undefined && sameGroups(left.fieldReaders[group]!, fields);
  });
}

/** Row groups starting with `!` are deny groups: a viewer holding the denied group must not see the row. */
/** A deny group (`!group`): it hides the row from viewers holding `group` and never makes it visible. */
export function isDenyGroup(group: string): boolean {
  return group.charCodeAt(0) === DENY;
}

export function isVisible(rowGroups: readonly string[], viewerGroups: ReadonlySet<string>): boolean {
  let allowed = false;
  for (const group of rowGroups) {
    if (group.charCodeAt(0) === DENY) {
      if (viewerGroups.has(group.slice(1))) return false;
    } else if (!allowed && viewerGroups.has(group)) allowed = true;
  }
  return allowed;
}

/** The row's allow groups the viewer holds (what the client stores for eviction). */
export function visibleGroups(rowGroups: readonly string[], viewerGroups: ReadonlySet<string>): string[] {
  return rowGroups.filter((group) => group.charCodeAt(0) !== DENY && viewerGroups.has(group));
}

/**
 * The restricted fields of a row the viewer reads, each with the allow groups through which they do (what the
 * client stores to hide the field again when it loses them). Assumes the row itself is visible.
 */
export function visibleFields(fieldReaders: FieldReaders, viewerGroups: ReadonlySet<string>): Record<string, string[]> {
  const allowed: Record<string, string[]> = {};
  const denied = new Set<string>();
  for (const [group, fields] of Object.entries(fieldReaders)) {
    if (group.charCodeAt(0) === DENY) {
      if (viewerGroups.has(group.slice(1))) for (const field of fields) denied.add(field);
    } else if (viewerGroups.has(group)) {
      for (const field of fields) (allowed[field] ??= []).push(group);
    }
  }
  for (const field of denied) delete allowed[field];
  return allowed;
}

/** The groups of the claims a session holds: one global group per claim the read rules use. */
export function claimGroups(plan: AccessPlan, claims: Iterable<string>): string[] {
  const held = new Set(claims);
  const out: string[] = [];
  for (const kind of plan.kinds.values()) if (kind.anchor.t === "claim" && held.has(kind.anchor.name)) out.push(groupKey(kind.id, "*"));
  return out.sort();
}

/** Whether a group is a claim's (`claimGroups`) rather than one the viewer's rules give them. */
export function isClaimGroup(plan: AccessPlan, group: string): boolean {
  return plan.kinds.get(group.slice(0, group.lastIndexOf("|")))?.anchor.t === "claim";
}

/** Evaluates routing (row → groups) and membership (viewer → groups) against any data source. */
export class Router {
  private readonly interpreter: RuleInterpreter;

  constructor(
    private readonly permissions: Permissions<any>,
    private readonly plan: AccessPlan,
    private readonly db: DataAccess,
  ) {
    this.interpreter = new RuleInterpreter(permissions, db);
  }

  /** Where the row is routed: its groups, and the groups that read each of its restricted fields. */
  async route(model: string, row: RowObject): Promise<Routing> {
    const routes = this.plan.routes[model];
    if (!routes) return UNROUTED;
    const groups = new Set<string>();
    await this.routeGroups(model, row, routes, (group) => groups.add(group));
    const fieldReaders: Record<string, string[]> = {};
    for (const [field, fieldRoutes] of Object.entries(this.plan.fieldRoutes[model] ?? {})) {
      await this.routeGroups(model, row, fieldRoutes, (group) => {
        const fields = (fieldReaders[group] ??= []);
        if (!fields.includes(field)) fields.push(field);
      });
    }
    const sortedReaders: Record<string, string[]> = {};
    for (const group of Object.keys(fieldReaders).sort()) sortedReaders[group] = fieldReaders[group]!.sort();
    return { groups: [...groups].sort(), fieldReaders: sortedReaders };
  }

  /**
   * Loads the rows the forward steps of `model`'s routes reach from `rows`, one query per step, so routing each
   * of them reads from the cache instead of the database.
   */
  async prefetch(model: string, rows: readonly RowObject[]): Promise<void> {
    if (!this.db.prefetch || rows.length === 0) return;
    const schema = this.permissions.schema;
    const routes = [...(this.plan.routes[model] ?? []), ...Object.values(this.plan.fieldRoutes[model] ?? {}).flat()];
    for (const route of routes) {
      let current = model;
      let frontier = rows;
      for (const step of route.steps) {
        if (step.t !== "fwd") break;
        const relation = schema.meta[current]!.forward[step.rel]!;
        // Rows already loaded (an earlier route took the same step) aren't queried again.
        frontier = await this.db.prefetch(relation.target, frontier.map((row) => row[relation.fk]).filter((id) => id != null).map(String));
        current = relation.target;
      }
    }
  }

  private async routeGroups(model: string, row: RowObject, routes: readonly Route[], add: (tag: string) => void): Promise<void> {
    const schema = this.permissions.schema;
    const out = { add };
    for (const route of routes) {
      if (route.guard && !(await this.interpreter.check(route.guard, model, row, NO_VIEWER))) continue;
      const kind = this.plan.kinds.get(route.kind)!;
      let frontier: { model: string; row: RowObject }[] = [{ model, row }];
      for (const step of route.steps) {
        const next: { model: string; row: RowObject }[] = [];
        for (const item of frontier) {
          if (step.t === "fwd") {
            const relation = schema.meta[item.model]!.forward[step.rel]!;
            const id = item.row[relation.fk] as string | null;
            if (id == null) continue;
            const target = await this.db.get(relation.target, id);
            if (target) next.push({ model: relation.target, row: target });
          } else {
            const inverse = schema.meta[item.model]!.inverse[step.inverse]!;
            for (const child of await this.db.find(inverse.source, inverse.fk, item.row.id)) {
              if (step.guard && !(await this.interpreter.check(step.guard, inverse.source, child, NO_VIEWER))) continue;
              next.push({ model: inverse.source, row: child });
            }
          }
        }
        frontier = next;
      }
      // Anchors that name no row: the route holds when its path reaches a row at all.
      if (kind.anchor.t === "public" || kind.anchor.t === "authenticated" || kind.anchor.t === "viewer" || kind.anchor.t === "claim") {
        if (frontier.length) out.add(groupKey(route.kind, "*"));
        continue;
      }
      const global = kind.anchor.t === "explicit" && route.userField === null;
      for (const item of frontier) {
        const anchor = global ? "*" : route.userField ? (item.row[route.userField] as string | null) : (item.row.id as string);
        if (anchor != null) out.add((route.deny ? "!" : "") + groupKey(route.kind, String(anchor)));
      }
    }
  }

  /**
   * The groups the viewer's rules give them (claim groups are the session's: `claimGroups`). These are what
   * the engine records per viewer and turns into group deltas when writes change them.
   */
  async viewerGroups(viewerId: string | null): Promise<string[]> {
    const out = new Set<string>();
    const viewerRow = viewerId === null ? null : await this.db.get(this.permissions.viewerModel, viewerId);
    const viewer = { id: viewerId };
    for (const kind of this.plan.kinds.values()) {
      if (kind.anchor.t === "claim") continue;
      if (kind.anchor.t === "public") {
        out.add(groupKey(kind.id, "*"));
        continue;
      }
      if (viewerId === null || !viewerRow) continue;
      if (kind.viewerFilter && !(await this.interpreter.check(kind.viewerFilter, this.permissions.viewerModel, viewerRow, viewer))) continue;
      switch (kind.anchor.t) {
        case "authenticated":
        case "viewer":
          out.add(groupKey(kind.id, "*"));
          break;
        case "user":
          out.add(groupKey(kind.id, viewerId));
          break;
        case "explicit":
          for (const anchor of await this.permissions.groups[kind.anchor.name]!.members(viewerId, this.db)) out.add(groupKey(kind.id, anchor));
          break;
        case "members": {
          const anchor = kind.anchor;
          for (const row of await this.db.find(anchor.source, anchor.viewerField, viewerId)) {
            if (anchor.filter && !(await this.interpreter.check(anchor.filter, anchor.source, row, viewer))) continue;
            const id = row[anchor.fk] as string | null;
            if (id != null) out.add(groupKey(kind.id, id));
          }
          break;
        }
      }
    }
    return [...out].sort();
  }

  /** Ids of `watch.target` rows whose routing may change when `row` of `watch.model` changes. */
  async affected(watch: Watch, row: RowObject): Promise<string[]> {
    let ids = [row.id as string];
    let current: RowObject[] = [row];
    for (const step of watch.reverse) {
      const next: RowObject[] = [];
      if (step.t === "fwd") {
        for (const item of current) next.push(...(await this.db.find(step.model, step.fk, item.id)));
      } else {
        for (const item of current) {
          const parentId = item[step.fk] as string | null;
          if (parentId == null) continue;
          const parent = await this.db.get(step.parent, parentId);
          if (parent) next.push(parent);
        }
      }
      current = next;
      ids = next.map((r) => r.id as string);
    }
    return ids;
  }

  /** Viewers whose groups may change when `row` of `model` changes. `"*"` means every viewer. */
  affectedViewers(model: string, before: RowObject | null, after: RowObject | null, changed: ReadonlySet<string> | null): string[] {
    const out = new Set<string>();
    for (const group of Object.values(this.permissions.groups)) {
      const affects = group.affects?.[model];
      if (!affects) continue;
      for (const row of [before, after]) {
        if (!row) continue;
        const result = affects(row);
        if (result === null) continue;
        for (const id of typeof result === "string" ? [result] : result) out.add(id);
      }
    }
    for (const source of this.plan.membershipSources) {
      if (source.model !== model) continue;
      if (changed && ![...source.fields].some((f) => changed.has(f))) continue;
      for (const row of [before, after]) {
        const id = row?.[source.viewerField] as string | null | undefined;
        if (id != null) out.add(id);
      }
    }
    if (model === this.permissions.viewerModel && (!changed || [...this.plan.viewerFields].some((f) => changed.has(f)))) {
      const id = (after ?? before)?.id as string | undefined;
      if (id) out.add(id);
    }
    return [...out];
  }
}
