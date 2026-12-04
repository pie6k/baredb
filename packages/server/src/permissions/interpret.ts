import type { SessionClaims } from "@clientdb/core";
import type { AnySchema } from "@clientdb/schema";
import type { Expr, PathRef, Permissions, Value } from "./ir";

export type RowObject = Record<string, unknown>;

/** Read access used by rule evaluation: an in-memory snapshot (oracle) or a Postgres transaction. */
export interface DataAccess {
  get(model: string, id: string): RowObject | null | Promise<RowObject | null>;
  find(model: string, field: string, value: unknown): RowObject[] | Promise<RowObject[]>;
  /** Loads rows by id ahead of the `get` calls that will read them (absent ones too); returns those that exist. */
  prefetch?(model: string, ids: readonly string[]): Promise<RowObject[]>;
}

export interface Viewer {
  readonly id: string | null;
  /** The session's claims (`$.claims`); none when absent. */
  readonly claims?: SessionClaims;
}

interface Ctx {
  readonly model: string;
  readonly row: RowObject;
  readonly depth: number;
}

/**
 * Direct interpreter of permission expressions. It is the reference oracle for routing: it knows
 * nothing about groups, it just answers "may this viewer see/write this row right now?".
 */
export class RuleInterpreter {
  constructor(
    private readonly permissions: Permissions<any>,
    private readonly db: DataAccess,
  ) {}

  private get schema(): AnySchema {
    return this.permissions.schema;
  }

  async canRead(model: string, row: RowObject, viewer: Viewer): Promise<boolean> {
    const rule = this.permissions.read[model];
    if (!rule) return false;
    return this.eval(rule, viewer, { model, row, depth: 0 });
  }

  /** Whether the viewer reads a restricted field of the row: the row's read rule and the field's rule hold. */
  async canReadField(model: string, field: string, row: RowObject, viewer: Viewer): Promise<boolean> {
    const rule = this.permissions.fieldRead[model]?.[field];
    if (!rule || !(await this.canRead(model, row, viewer))) return false;
    return this.eval(rule, viewer, { model, row, depth: 0 });
  }

  async check(expr: Expr, model: string, row: RowObject, viewer: Viewer): Promise<boolean> {
    return this.eval(expr, viewer, { model, row, depth: 0 });
  }

  private async walk(model: string, row: RowObject | null, rels: readonly string[]): Promise<{ model: string; row: RowObject | null }> {
    let currentModel = model;
    let current = row;
    for (const rel of rels) {
      if (!current) return { model: currentModel, row: null };
      const relation = this.schema.meta[currentModel]!.forward[rel]!;
      const id = current[relation.fk] as string | null;
      currentModel = relation.target;
      current = id == null ? null : await this.db.get(relation.target, id);
    }
    return { model: currentModel, row: current };
  }

  private async resolve(ref: PathRef, viewer: Viewer, ctx: Ctx): Promise<{ ok: boolean; value: unknown }> {
    let start: { model: string; row: RowObject | null };
    if (ref.root === "viewer") {
      if (viewer.id === null) return { ok: false, value: undefined };
      const model = this.permissions.viewerModel;
      start = { model, row: await this.db.get(model, viewer.id) };
    } else {
      start = { model: ctx.model, row: ctx.row };
    }
    const end = await this.walk(start.model, start.row, ref.rels);
    if (!end.row) return { ok: false, value: undefined };
    return { ok: true, value: end.row[ref.field] ?? null };
  }

  private value(value: Value, viewer: Viewer): { ok: boolean; v: unknown } {
    if (value.t === "lit") return { ok: true, v: value.v };
    if (value.t === "claim") return { ok: false, v: undefined };
    return viewer.id === null ? { ok: false, v: undefined } : { ok: true, v: viewer.id };
  }

  private async eval(expr: Expr, viewer: Viewer, ctx: Ctx): Promise<boolean> {
    switch (expr.t) {
      case "true":
        return true;
      case "false":
        return false;
      case "public":
        return true;
      case "authenticated":
        return viewer.id !== null;
      case "and":
        for (const item of expr.items) if (!(await this.eval(item, viewer, ctx))) return false;
        return true;
      case "or":
        for (const item of expr.items) if (await this.eval(item, viewer, ctx)) return true;
        return false;
      case "not":
        return !(await this.eval(expr.item, viewer, ctx));
      case "named":
      case "label":
        return this.eval(expr.item, viewer, ctx);
      case "cmp": {
        const resolved = await this.resolve(expr.ref, viewer, ctx);
        if (!resolved.ok) return false;
        if (expr.op === "in" || expr.op === "nin") {
          const hit = (expr.value as readonly unknown[]).includes(resolved.value);
          return expr.op === "in" ? hit : !hit;
        }
        if ((expr.value as Value).t === "claim") {
          const held = viewer.claims?.[(expr.value as Extract<Value, { t: "claim" }>).name];
          const values = held === undefined || held === true ? [] : typeof held === "string" ? [held] : held;
          const hit = resolved.value !== null && values.includes(String(resolved.value));
          return expr.op === "eq" ? hit : !hit;
        }
        const target = this.value(expr.value as Value, viewer);
        if (!target.ok) return false;
        const equal = Object.is(resolved.value, target.v);
        return expr.op === "eq" ? equal : !equal;
      }
      case "some": {
        const parent = await this.walk(ctx.model, ctx.row, expr.rels);
        if (!parent.row) return false;
        const inverse = this.schema.meta[parent.model]!.inverse[expr.inverse]!;
        const children = await this.db.find(inverse.source, inverse.fk, parent.row.id);
        for (const child of children) {
          if (await this.eval(expr.where, viewer, { model: inverse.source, row: child, depth: ctx.depth })) return true;
        }
        return false;
      }
      case "explicit": {
        if (viewer.id === null) return false;
        let anchor = "*";
        if (expr.ref) {
          const resolved = await this.resolve(expr.ref, viewer, ctx);
          if (!resolved.ok || resolved.value == null) return false;
          anchor = String(resolved.value);
        }
        const members = await this.permissions.groups[expr.name]!.members(viewer.id, this.db);
        return members.includes(anchor);
      }
      case "claim":
        return viewer.claims?.[expr.name] === true;
      case "canRead": {
        if (ctx.depth > 16) throw new Error(`canRead() on ${ctx.model} follows more than 16 canRead() rules in a row; the read rules refer to each other in a cycle`);
        const target = await this.walk(ctx.model, ctx.row, expr.rels);
        if (!target.row) return false;
        const rule = this.permissions.read[target.model];
        if (!rule) return false;
        return this.eval(rule, viewer, { model: target.model, row: target.row, depth: ctx.depth + 1 });
      }
    }
  }
}
