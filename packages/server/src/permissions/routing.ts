import type { AccessPlan, Route, Watch } from "./compile";
import type { Permissions } from "./ir";
import { RuleInterpreter, type DataAccess, type RowObject } from "./interpret";

const NO_VIEWER = { id: null };

export function groupKey(kind: string, anchor: string): string {
  return `${kind}|${anchor}`;
}

const DENY = 33; /* ! */
const FIELD = 64; /* @ */

/**
 * A restricted field's routing travels with the row's tags: `@<field>@<group>` (a deny tag `@<field>@!<group>`)
 * for each group whose viewers read the field.
 */
export function fieldTag(field: string, group: string): string {
  return `@${field}@${group}`;
}

/** The row's tags without its field tags. */
export function rowTags(tags: readonly string[]): string[] {
  return tags.filter((tag) => tag.charCodeAt(0) !== FIELD);
}

function visibleIn(tags: Iterable<string>, viewerGroups: ReadonlySet<string>): boolean {
  let allowed = false;
  for (const g of tags) {
    const first = g.charCodeAt(0);
    if (first === FIELD) continue;
    if (first === DENY) {
      if (viewerGroups.has(g.slice(1))) return false;
    } else if (!allowed && viewerGroups.has(g)) allowed = true;
  }
  return allowed;
}

/** Row tags starting with `!` are deny tags: a viewer holding the denied group must not see the row. */
export function isVisible(rowGroups: readonly string[], viewerGroups: ReadonlySet<string>): boolean {
  return visibleIn(rowGroups, viewerGroups);
}

/** The row's allow tags the viewer holds (what the client stores for eviction). */
export function visibleGroups(rowGroups: readonly string[], viewerGroups: ReadonlySet<string>): string[] {
  return rowGroups.filter((g) => g.charCodeAt(0) !== DENY && g.charCodeAt(0) !== FIELD && viewerGroups.has(g));
}

/**
 * The restricted fields of a row the viewer reads, each with the allow groups through which it does (what the
 * client stores to hide the field again when it loses them). Assumes the row itself is visible.
 */
export function visibleFields(rowGroups: readonly string[], viewerGroups: ReadonlySet<string>): Record<string, string[]> {
  const byField = new Map<string, string[]>();
  for (const tag of rowGroups) {
    if (tag.charCodeAt(0) !== FIELD) continue;
    const split = tag.indexOf("@", 1);
    const field = tag.slice(1, split);
    let tags = byField.get(field);
    if (!tags) byField.set(field, (tags = []));
    tags.push(tag.slice(split + 1));
  }
  const out: Record<string, string[]> = {};
  for (const [field, tags] of byField) if (visibleIn(tags, viewerGroups)) out[field] = visibleGroups(tags, viewerGroups);
  return out;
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

  /** The row's tags: its groups, deny tags, and the field tags of its restricted fields. */
  async rowGroups(model: string, row: RowObject): Promise<string[]> {
    const routes = this.plan.routes[model];
    if (!routes) return [];
    const out = new Set<string>();
    await this.routeGroups(model, row, routes, (tag) => out.add(tag));
    for (const [field, fieldRoutes] of Object.entries(this.plan.fieldRoutes[model] ?? {})) {
      await this.routeGroups(model, row, fieldRoutes, (tag) => out.add(fieldTag(field, tag)));
    }
    return [...out].sort();
  }

  private async routeGroups(model: string, row: RowObject, routes: readonly Route[], add: (tag: string) => void): Promise<void> {
    const schema = this.permissions.schema;
    const out = { add };
    for (const route of routes) {
      if (route.guard && !(await this.interpreter.check(route.guard, model, row, NO_VIEWER))) continue;
      const kind = this.plan.kinds.get(route.kind)!;
      if (kind.anchor.t === "public" || kind.anchor.t === "authenticated" || kind.anchor.t === "viewer" || kind.anchor.t === "claim") {
        out.add(groupKey(route.kind, "*"));
        continue;
      }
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
