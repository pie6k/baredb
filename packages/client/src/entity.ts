import type { AnySchema, ModelNames, Row, Update } from "@clientdb/schema";
import type { Rec } from "./store";
import type { BaseEntity, Collection, DeleteResult, TxHandle } from "./types";

/** The subset of the client engine that entity accessors call into. */
export interface EntityHost {
  readField(rec: Rec, field: number): unknown;
  writeField(rec: Rec, field: number, value: unknown): void;
  setFields(rec: Rec, data: Record<string, unknown>): void;
  getEntity(model: string, id: string): object | undefined;
  inverseCollection(model: string, relation: string, id: string): Collection<object>;
  save(rec: Rec): TxHandle | null;
  revert(rec: Rec): void;
  update(rec: Rec, data: Record<string, unknown>): TxHandle;
  archive(rec: Rec): TxHandle;
  unarchive(rec: Rec): TxHandle;
  delete(rec: Rec): DeleteResult;
  loadSubtree(rec: Rec): Promise<void>;
  isDirty(rec: Rec): boolean;
  dirtyFields(rec: Rec): string[];
  isArchived(rec: Rec): boolean;
  isDeleted(rec: Rec): boolean;
  toJSON(rec: Rec): Record<string, unknown>;
}

let initHost: EntityHost | null = null;
let initRec: Rec | null = null;

/** Instantiates a model class without constructor arguments; `$host`/`$rec` are set in the base constructor. */
export function instantiate(Cls: new () => object, host: EntityHost, rec: Rec): object {
  initHost = host;
  initRec = rec;
  try {
    return new Cls();
  } finally {
    initHost = null;
    initRec = null;
  }
}

export abstract class EntityBase {
  /** @internal */ readonly $host: EntityHost;
  /** @internal */ readonly $rec: Rec;

  constructor() {
    if (!initHost || !initRec) throw new Error("Model instances are created by the client; use db.<model>.create()");
    this.$host = initHost;
    this.$rec = initRec;
  }

  get isDirty(): boolean {
    return this.$host.isDirty(this.$rec);
  }
  get dirtyFields(): string[] {
    return this.$host.dirtyFields(this.$rec);
  }
  get isArchived(): boolean {
    return this.$host.isArchived(this.$rec);
  }
  get isDeleted(): boolean {
    return this.$host.isDeleted(this.$rec);
  }
  set(data: Record<string, unknown>): this {
    this.$host.setFields(this.$rec, data);
    return this;
  }
  save(): TxHandle | null {
    return this.$host.save(this.$rec);
  }
  revert(): void {
    this.$host.revert(this.$rec);
  }
  update(data: Record<string, unknown>): TxHandle {
    return this.$host.update(this.$rec, data);
  }
  archive(): TxHandle {
    return this.$host.archive(this.$rec);
  }
  unarchive(): TxHandle {
    return this.$host.unarchive(this.$rec);
  }
  delete(): DeleteResult {
    return this.$host.delete(this.$rec);
  }
  loadSubtree(): Promise<void> {
    return this.$host.loadSubtree(this.$rec);
  }
  toJSON(): Record<string, unknown> {
    return this.$host.toJSON(this.$rec);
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
export function Model<S extends AnySchema, N extends ModelNames<S>>(schema: S, name: N): ModelClass<S, N> {
  let perSchema = classCache.get(schema);
  if (!perSchema) classCache.set(schema, (perSchema = new Map()));
  const cached = perSchema.get(name);
  if (cached) return cached as unknown as ModelClass<S, N>;

  const meta = schema.meta[name];
  if (!meta) throw new Error(`Unknown model "${name}"`);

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
        return this.$host.readField(this.$rec, index);
      },
      set(this: EntityBase, value: unknown) {
        if (index === 0) throw new Error(`Cannot change the id of ${name}`);
        this.$host.writeField(this.$rec, index, value);
      },
    });
  });

  for (const relation of Object.values(meta.forward)) {
    const fkIndex = meta.fieldIndex[relation.fk]!;
    Object.defineProperty(proto, relation.name, {
      configurable: true,
      get(this: EntityBase) {
        const id = this.$host.readField(this.$rec, fkIndex) as string | null;
        return id == null ? null : (this.$host.getEntity(relation.target, id) ?? null);
      },
    });
  }

  for (const relation of Object.values(meta.inverse)) {
    Object.defineProperty(proto, relation.name, {
      configurable: true,
      get(this: EntityBase) {
        return this.$host.inverseCollection(name, relation.name, this.$rec.id);
      },
    });
  }

  perSchema.set(name, Generated);
  return Generated as unknown as ModelClass<S, N>;
}

export type { Row, Update };
