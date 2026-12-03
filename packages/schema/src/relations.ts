export type OnDelete = "restrict" | "setNull" | "cascade";

export interface RelationConfig {
  readonly target: string;
  readonly inverse: string;
  readonly foreignKey?: string;
  readonly onDelete?: OnDelete;
  readonly eager: boolean;
  readonly nullable: boolean;
}

export interface BelongsToOptions<Inverse extends string, Key extends string, Delete extends OnDelete | undefined> {
  /** The collection this relation adds to the target model: `inverse: "todos"` gives `user.todos`. */
  readonly inverse: Inverse;
  /** The key column. Defaults to the relation name plus `Id`: `author` → `authorId`. */
  readonly foreignKey?: Key;
  /**
   * What deleting the target does: `setNull` (the default of nullable relations), `restrict` (of required ones)
   * or `cascade`. A `cascade` row lives and dies with its target: deleting the target deletes it (and undo
   * restores it), and it counts as archived while the target is.
   */
  readonly onDelete?: Delete;
  /** Whenever a target row arrives on a device, the rows that point at it through this relation come with it. */
  readonly eager?: boolean;
}

/**
 * A to-one relation, declared on the model that holds the key: `author: t.belongsTo("user", { inverse: "todos" })`
 * adds the key column `authorId`, the relation `todo.author` and the collection `user.todos`.
 */
export class BelongsTo<
  Target extends string,
  Inverse extends string,
  Key extends string,
  Nullable extends boolean,
  Delete extends OnDelete | undefined,
> {
  declare readonly __relation: { target: Target; inverse: Inverse; key: Key; nullable: Nullable; onDelete: Delete };

  constructor(readonly config: RelationConfig) {}

  /** The relation is optional: its key column is nullable. */
  nullable(): BelongsTo<Target, Inverse, Key, true, Delete> {
    return new BelongsTo({ ...this.config, nullable: true });
  }
}

export type AnyBelongsTo = BelongsTo<string, string, string, boolean, OnDelete | undefined>;

export function belongsTo<
  const Target extends string,
  const Inverse extends string,
  const Key extends string = "",
  const Delete extends OnDelete | undefined = undefined,
>(target: Target, options: BelongsToOptions<Inverse, Key, Delete>): BelongsTo<Target, Inverse, Key, false, Delete> {
  return new BelongsTo({
    target,
    inverse: options.inverse,
    ...(options.foreignKey !== undefined ? { foreignKey: options.foreignKey } : {}),
    ...(options.onDelete !== undefined ? { onDelete: options.onDelete } : {}),
    eager: options.eager === true,
    nullable: false,
  });
}

/** The key column of relation `Name`: `foreignKey`, or the name plus `Id`. */
export type KeyColumn<Name extends string, Key extends string> = Key extends "" ? `${Name}Id` : Key;

/**
 * A compiled relation: `child.fk → parent`, exposed as `child[as]` and `parent[inverse]`. Derived from the
 * `t.belongsTo` properties of the models.
 */
export interface Edge<
  Child extends string = string,
  FK extends string = string,
  Parent extends string = string,
  As extends string = string,
  Inverse extends string = string,
  Nullable extends boolean = boolean,
> {
  readonly kind: "belongsTo";
  readonly child: Child;
  readonly fk: FK;
  readonly parent: Parent;
  readonly as: As;
  readonly inverse: Inverse;
  readonly nullable: Nullable;
  readonly onDelete: OnDelete;
  readonly eager: boolean;
}

export type AnyEdge = Edge<string, string, string, string, string, boolean>;
