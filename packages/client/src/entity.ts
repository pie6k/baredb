import type { RowState } from "@clientdb/core";
import type { AnySchema, ClientModelNames, ModelNames, Row, Update } from "@clientdb/schema";
import type { BaseEntity, Collection, DeleteResult, ForceSyncOutcome, TransactionHandle } from "./types";

/** The client operations entity accessors and methods call into. */
export interface EntityHost {
  readonly reactivity: { isTracking(): boolean };
  readField(row: RowState, field: number): unknown;
  writeField(row: RowState, field: number, value: unknown): void;
  setFields(row: RowState, data: Record<string, unknown>): void;
  getEntity(model: string, id: string): object | undefined;
  inverseCollection(model: string, relation: string, id: string): Collection<object>;
  save(row: RowState): TransactionHandle | null;
  revert(row: RowState): void;
  update(row: RowState, data: Record<string, unknown>): TransactionHandle;
  archive(row: RowState): TransactionHandle;
  unarchive(row: RowState): TransactionHandle;
  delete(row: RowState): DeleteResult;
  loadSubtree(row: RowState): Promise<void>;
  forceSync(model: string, ids: readonly string[]): Promise<ForceSyncOutcome>;
  isDirty(row: RowState): boolean;
  dirtyFields(row: RowState): string[];
  isArchived(row: RowState): boolean;
  isDeleted(row: RowState): boolean;
  toJSON(row: RowState): Record<string, unknown>;
}

type UntrackedReadHook = (model: string, property: string) => void;
let untrackedRead: UntrackedReadHook | null = null;

/**
 * Development aid: `hook` is called when an entity field (other than `id`) or relation is read outside a
 * reactive derivation, e.g. during a React render outside `useLive`/`live()`. Returns a disposer.
 */
export function onUntrackedRead(hook: UntrackedReadHook): () => void {
  untrackedRead = hook;
  return () => {
    if (untrackedRead === hook) untrackedRead = null;
  };
}

/** Rows being instantiated (a stack, so a constructor may itself touch other entities). */
const initializing: { host: EntityHost; row: RowState }[] = [];

/** Instantiates a model class without constructor arguments; `$host`/`$row` are set in the base constructor. */
export function instantiate(Cls: new () => object, host: EntityHost, row: RowState): object {
  initializing.push({ host, row });
  try {
    return new Cls();
  } finally {
    initializing.pop();
  }
}

export abstract class EntityBase {
  /** @internal */ readonly $host: EntityHost;
  /** @internal */ readonly $row: RowState;

  constructor() {
    const init = initializing[initializing.length - 1];
    if (!init) throw new Error("Model instances are created by the client; use db.<model>.create()");
    this.$host = init.host;
    this.$row = init.row;
  }

  get isDirty(): boolean {
    return this.$host.isDirty(this.$row);
  }
  get dirtyFields(): string[] {
    return this.$host.dirtyFields(this.$row);
  }
  get isArchived(): boolean {
    return this.$host.isArchived(this.$row);
  }
  get isDeleted(): boolean {
    return this.$host.isDeleted(this.$row);
  }
  set(data: Record<string, unknown>): this {
    this.$host.setFields(this.$row, data);
    return this;
  }
  save(): TransactionHandle | null {
    return this.$host.save(this.$row);
  }
  revert(): void {
    this.$host.revert(this.$row);
  }
  update(data: Record<string, unknown>): TransactionHandle {
    return this.$host.update(this.$row, data);
  }
  archive(): TransactionHandle {
    return this.$host.archive(this.$row);
  }
  unarchive(): TransactionHandle {
    return this.$host.unarchive(this.$row);
  }
  delete(options?: { readonly ensureUndoable?: boolean }): DeleteResult | Promise<DeleteResult> {
    if (!options?.ensureUndoable) return this.$host.delete(this.$row);
    const row = this.$row;
    // Fetch the cascading descendants not on the device first, so undo can restore the whole subtree.
    return this.$host.loadSubtree(row).then(() => this.$host.delete(row));
  }
  loadSubtree(): Promise<void> {
    return this.$host.loadSubtree(this.$row);
  }
  forceSync(): Promise<ForceSyncOutcome> {
    return this.$host.forceSync(this.$row.model, [this.$row.id]);
  }
  toJSON(): Record<string, unknown> {
    return this.$host.toJSON(this.$row);
  }
}

export type ModelClass<S extends AnySchema, N extends ModelNames<S>> = (new () => BaseEntity<S, N>) & {
  readonly modelName: N;
  readonly schema: S;
};

const classCache = new WeakMap<AnySchema, Map<string, new () => object>>();

function pascal(name: string) {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Returns the runtime-generated base class for a model: prototype accessors for fields and relations,
 * built once per (schema, model). Extend it with an ordinary class to add custom logic.
 */
export function Model<S extends AnySchema, N extends ClientModelNames<S>>(schema: S, name: N): ModelClass<S, N> {
  let perSchema = classCache.get(schema);
  if (!perSchema) classCache.set(schema, (perSchema = new Map()));
  const cached = perSchema.get(name);
  if (cached) return cached as unknown as ModelClass<S, N>;

  const meta = schema.meta[name];
  if (!meta) throw new Error(`Unknown model "${name}"`);
  if (meta.serverOnly) throw new Error(`Model "${name}" is serverOnly and never reaches clients`);

  const Generated = class extends EntityBase {};
  Object.defineProperty(Generated, "name", { value: pascal(name) });
  Object.defineProperty(Generated, "modelName", { value: name });
  Object.defineProperty(Generated, "schema", { value: schema });
  const proto = Generated.prototype as object;
  Object.defineProperty(proto, "$model", { value: name });

  meta.fieldNames.forEach((field, index) => {
    Object.defineProperty(proto, field, {
      configurable: true,
      get(this: EntityBase) {
        if (untrackedRead && index !== 0 && !this.$host.reactivity.isTracking()) untrackedRead(name, field);
        return this.$host.readField(this.$row, index);
      },
      set(this: EntityBase, value: unknown) {
        if (index === 0) throw new Error(`Cannot change the id of ${name}`);
        this.$host.writeField(this.$row, index, value);
      },
    });
  });

  for (const relation of Object.values(meta.forward)) {
    if (schema.meta[relation.target]!.serverOnly) continue;
    const fkIndex = meta.fieldIndex[relation.fk]!;
    Object.defineProperty(proto, relation.name, {
      configurable: true,
      get(this: EntityBase) {
        if (untrackedRead && !this.$host.reactivity.isTracking()) untrackedRead(name, relation.name);
        const id = this.$host.readField(this.$row, fkIndex) as string | null;
        return id == null ? null : (this.$host.getEntity(relation.target, id) ?? null);
      },
    });
  }

  for (const relation of Object.values(meta.inverse)) {
    if (schema.meta[relation.source]!.serverOnly) continue;
    Object.defineProperty(proto, relation.name, {
      configurable: true,
      get(this: EntityBase) {
        if (untrackedRead && !this.$host.reactivity.isTracking()) untrackedRead(name, relation.name);
        return this.$host.inverseCollection(name, relation.name, this.$row.id);
      },
    });
  }

  perSchema.set(name, Generated);
  return Generated as unknown as ModelClass<S, N>;
}

export type { Row, Update };
