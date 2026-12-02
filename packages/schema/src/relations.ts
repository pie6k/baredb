import type { Field } from "./fields";
import type { AnyModel } from "./model";

export type OnDelete = "restrict" | "setNull" | "cascade";

/**
 * A relation edge: `child.fk → parent`, exposed as `child[as]` and `parent[inverse]`.
 * Edges are declared once, between model objects, so neither side can reference a missing model.
 */
export interface Edge<
  Child extends string = string,
  FK extends string = string,
  Parent extends string = string,
  As extends string = string,
  Inverse extends string = string,
  Nullable extends boolean = boolean,
  Owned extends boolean = boolean,
> {
  readonly kind: "belongsTo";
  readonly child: Child;
  readonly fk: FK;
  readonly parent: Parent;
  readonly as: As;
  readonly inverse: Inverse;
  readonly nullable: Nullable;
  readonly owned: Owned;
  readonly onDelete: OnDelete;
}

export type AnyEdge = Edge<string, string, string, string, string, boolean, boolean>;

type StringFieldKeys<C extends AnyModel> = {
  [K in keyof C["fields"] & string]: K extends "id"
    ? never
    : C["fields"][K] extends Field<string, any, any>
      ? K
      : never;
}[keyof C["fields"] & string];

type IsNullableField<C extends AnyModel, K extends keyof C["fields"]> =
  C["fields"][K] extends Field<any, infer N, any> ? N : false;

export interface BelongsToOptions<As extends string, Inv extends string, Nullable extends boolean, Own extends boolean> {
  readonly as: As;
  readonly inverse: Inv;
  /**
   * The child lives and dies with its parent: deletes cascade, archive state is inherited, and without a read
   * rule of its own the child is readable exactly when the parent is (`parent.canRead()`). Needs a non-null FK.
   */
  readonly owned?: Nullable extends true ? false : Own;
  /** Not with `owned`: owned children always cascade. */
  readonly onDelete?: Own extends true ? never : Nullable extends true ? OnDelete : Exclude<OnDelete, "setNull">;
}

export interface RelationBuilder<M extends Record<string, AnyModel>> {
  belongsTo<
    C extends M[keyof M],
    K extends StringFieldKeys<C>,
    P extends M[keyof M],
    const As extends string,
    const Inv extends string,
    const Own extends boolean = false,
  >(
    child: C,
    fk: K,
    parent: P,
    options: BelongsToOptions<As, Inv, IsNullableField<C, K>, Own>,
  ): Edge<C["name"], K, P["name"], As, Inv, IsNullableField<C, K>, Own extends true ? true : false>;
}

export function createRelationBuilder<M extends Record<string, AnyModel>>(): RelationBuilder<M> {
  return {
    belongsTo(child, fk, parent, options) {
      const fieldConfig = child.fields[fk]?.config;
      if (!fieldConfig) throw new Error(`Relation ${child.name}.${options.as}: unknown field "${fk}"`);
      const nullable = fieldConfig.nullable;
      const ownedOption: unknown = options.owned;
      if (typeof ownedOption === "object" && ownedOption !== null) {
        throw new Error(
          `Relation ${child.name}.${options.as}: \`owned: { inheritAccess }\` was removed; use \`owned: true\` (give the child its own read rule to not inherit the parent's)`,
        );
      }
      const owned = ownedOption === true;
      if (owned && options.onDelete !== undefined) {
        throw new Error(`Relation ${child.name}.${options.as}: owned relations always cascade; remove onDelete: "${options.onDelete}"`);
      }
      if (owned && nullable) {
        throw new Error(`Relation ${child.name}.${options.as}: owned relations require a non-null foreign key`);
      }
      const onDelete: OnDelete = owned ? "cascade" : (options.onDelete ?? (nullable ? "setNull" : "restrict"));
      return {
        kind: "belongsTo",
        child: child.name,
        fk,
        parent: parent.name,
        as: options.as,
        inverse: options.inverse,
        nullable,
        owned,
        onDelete,
      } as never;
    },
  };
}

/** `"model.prop"` keys for every field, used to detect relation names that shadow fields. */
type FieldPropKeys<M extends Record<string, AnyModel>> = {
  [K in keyof M & string]: `${K}.${keyof M[K]["fields"] & string}`;
}[keyof M & string];

type CheckEdges<E extends readonly unknown[], Seen extends string> = E extends readonly [infer H, ...infer R]
  ? H extends Edge<infer C, any, infer P, infer As, infer Inv, any, any>
    ? `${C}.${As}` extends Seen
      ? `relation "${As}" on "${C}" collides with an existing field or relation`
      : `${P}.${Inv}` extends Seen
        ? `inverse "${Inv}" on "${P}" collides with an existing field or relation`
        : `${C}.${As}` extends `${P}.${Inv}`
          ? `relation "${As}" and its inverse collide on "${C}"`
          : CheckEdges<R, Seen | `${C}.${As}` | `${P}.${Inv}`>
    : "invalid relation edge"
  : true;

export type ValidateEdges<M extends Record<string, AnyModel>, E extends readonly unknown[]> =
  CheckEdges<E, FieldPropKeys<M>> extends infer Result
    ? Result extends true
      ? unknown
      : { readonly __schemaError: Result }
    : never;
