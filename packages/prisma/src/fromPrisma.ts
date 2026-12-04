import {
  createSchema,
  model,
  t,
  withStorage,
  type UniqueKeyName,
  type AnyField,
  type BelongsTo,
  type ClaimKind,
  type ClaimType,
  type ClaimsOf,
  type Edge,
  type Field,
  type LoadMode,
  type Model,
  type ModelDef,
  type OnDelete,
  type Schema,
} from "@clientdb/schema";
import type { PrismaDatamodel, PrismaField, PrismaModel } from "./dmmf";
import { idFromOf, modelKey } from "./keys";
import { prismaMapping } from "./mapping";

/* ------------------------------------------------------------------------------------------------
 * Types: the clientdb schema inferred from the `as const` datamodel
 * ---------------------------------------------------------------------------------------------- */

type ModelsOf<D extends PrismaDatamodel> = D["models"][number];
type ModelNamed<D extends PrismaDatamodel, N> = Extract<ModelsOf<D>, { readonly name: N }>;
/**
 * clientdb's own tables, and the ones earlier versions kept in schema.prisma (`model ClientdbChange`,
 * `@@map("clientdb_changes")`): never app models, so no option can name them and nothing syncs them.
 */
type ClientdbModel = { readonly dbName: `clientdb_${string}` } | { readonly name: `Clientdb${string}` };

/** App models: every Prisma model but clientdb's own. */
export type PrismaModelName<D extends PrismaDatamodel> = Exclude<ModelsOf<D>, ClientdbModel>["name"];

type ScalarFields<M extends PrismaModel> = Extract<M["fields"][number], { readonly kind: "scalar" | "enum" }>;
type ScalarFieldName<D extends PrismaDatamodel, N> = ScalarFields<ModelNamed<D, N>>["name"];
/** List relations whose other side is a list too: implicit many-to-many relations (Prisma's hidden join table). */
type ManyToManyName<D extends PrismaDatamodel, N> = {
  [F in BackRelations<ModelNamed<D, N>> as F extends { readonly isList: true }
    ? Extract<BackRelations<ModelNamed<D, F["type"]>>, { readonly isList: true; readonly relationName: F["relationName"] }> extends never
      ? never
      : F["name"]
    : never]: true;
} extends infer Names
  ? keyof Names
  : never;
/** Relation fields that hold a (single-column) foreign key: the `belongsTo` side. */
type ForeignKeyRelations<M extends PrismaModel> = Extract<M["fields"][number], { readonly kind: "object"; readonly relationFromFields: readonly [string] }>;
/** Relation fields without the foreign key: lists (`User.memberships`) and the back side of one-to-one relations. */
type BackRelations<M extends PrismaModel> = Extract<M["fields"][number], { readonly kind: "object"; readonly relationFromFields: readonly [] }>;
type ForeignKeyOf<R extends PrismaField> = NonNullable<R["relationFromFields"]>[0];
type ForeignKeyNullable<M extends PrismaModel, Key> = Extract<M["fields"][number], { readonly name: Key }>["isRequired"] extends true ? false : true;

/**
 * Options of one relation that holds a foreign key. What deleting the parent does comes from the relation's
 * `onDelete` in schema.prisma.
 */
export interface PrismaRelationOptions {
  /** Whenever a parent row arrives on a device, the rows that point at it through this relation come with it. */
  readonly eager?: true;
  /** The rules may hide the target from a viewer who reads the row: the relation is typed `Target | null` on clients. */
  readonly mayBeUnreadable?: true;
}

/** What `fromPrisma` adds to one Prisma model: what schema.prisma can't say. */
export interface PrismaModelOptions<Fields extends string = string, Relations extends string = string> {
  /** `"eager"`: every row the session may read arrives when the client starts. Default `"lazy"`. */
  readonly load?: LoadMode;
  /** Ids generated on devices are `<prefix>_<UUIDv7>`, e.g. `pay_01932c…`. Needs a `String` id column (not `@db.Uuid`). */
  readonly id?: { readonly prefix: string };
  /** Fields only some viewers receive: each needs a field rule, `read: { when, fields: { key } }`. */
  readonly restricted?: readonly Fields[];
  /** Options of the relation fields that hold a foreign key (`TeamMember.team`), by relation field name. */
  readonly relations?: { readonly [R in Relations]?: PrismaRelationOptions };
  /**
   * Enables `archive()` / `unarchive()`: archived rows are hidden on devices and kept in the database until
   * `retention.archived` deletes them. Needs nullable `archivedAt DateTime?` and `archivedBy String?` columns.
   */
  readonly archivable?: boolean;
  /**
   * Unique keys schema.prisma can't declare, such as a partial unique index from a migration of your own:
   * `unique: [["requestId", "label"]]`. `@unique` and `@@unique` keys are read from schema.prisma.
   */
  readonly unique?: readonly (readonly Fields[])[];
}

type ModelOptionsFor<D extends PrismaDatamodel, N> = PrismaModelOptions<ScalarFieldName<D, N>, ForeignKeyRelations<ModelNamed<D, N>>["name"]>;

export interface FromPrismaOptions<D extends PrismaDatamodel> {
  /**
   * The models that sync, and no others: every other model is left out of the clientdb schema, except `serverOnly`
   * ones. Without it, every model syncs but those in `exclude` and the auth models. Can't be combined with `exclude`.
   */
  readonly sync?: readonly PrismaModelName<D>[];
  /** Models left out of the clientdb schema entirely (auth sessions, secrets, server-side queues); every other model syncs. */
  readonly exclude?: readonly PrismaModelName<D>[];
  /**
   * Models that stay in the schema, so rules can read them, but never sync: no rules needed, no client API.
   * For example a membership table that decides access but that devices never see.
   */
  readonly serverOnly?: readonly PrismaModelName<D>[];
  /**
   * Auth-library models (`Session`, `Account`, `Verification`, `VerificationToken`) to sync anyway: without `sync`,
   * they are left out. With `sync`, list them there instead.
   */
  readonly syncAuthModels?: readonly Extract<PrismaModelName<D>, AuthModel>[];
  /**
   * Columns whose names look secret (token, secret, hash, password, salt, key) that are fine to sync. Every such
   * column must be in `omit`, `restricted` or here, so a new `apiToken` column never reaches browsers by accident.
   */
  readonly notSecret?: { readonly [N in PrismaModelName<D>]?: readonly ScalarFieldName<D, N>[] };
  /** Fields that never sync (token hashes, secrets). Omitted columns keep their database defaults on insert. */
  readonly omit?: { readonly [N in PrismaModelName<D>]?: readonly (ScalarFieldName<D, N> | ManyToManyName<D, N>)[] };
  /** The model whose rows are the signed-in users (`db.$viewer`, `$.viewer`). Default: `User`, when there is one. */
  readonly viewer?: PrismaModelName<D>;
  /**
   * Values the session callback sets on each session, which rules read as `$.claims.<name>`:
   * `claims: { staff: claim.boolean(), currentTeam: claim.idOf("team") }` (models by their schema name, `team` for
   * `Team`). A claim is whatever the callback sets: the callback checks it, or the rules that use it also check
   * membership.
   */
  readonly claims?: Readonly<Record<string, ClaimType<ClaimKind, Uncapitalize<PrismaModelName<D>> | null>>>;
  /**
   * Per-model options, keyed by Prisma model name: load mode, id prefix, restricted fields, archiving and relation options.
   * A model not listed syncs lazily, with no extra options.
   */
  readonly models?: { readonly [N in PrismaModelName<D>]?: ModelOptionsFor<D, N> };
}

/** Auth-library models: left out unless `sync` or `syncAuthModels` names them. */
export const AUTH_MODELS = ["Session", "Account", "Verification", "VerificationToken"] as const;
type AuthModel = (typeof AUTH_MODELS)[number];
type ListOf<O, Key extends string> = O extends { readonly [K in Key]: readonly (infer X)[] } ? X : never;
type ServerOnlyOf<O> = ListOf<O, "serverOnly">;
/** The models in the clientdb schema: `sync` and `serverOnly` ones, or every model but `exclude` and auth ones. */
type Kept<D extends PrismaDatamodel, O> = O extends { readonly sync: readonly unknown[] }
  ? Extract<PrismaModelName<D>, ListOf<O, "sync"> | ServerOnlyOf<O>>
  : Exclude<PrismaModelName<D>, ListOf<O, "exclude"> | Exclude<AuthModel, ListOf<O, "syncAuthModels">>>;
type ListedOf<O, Key extends string, N> = O extends { readonly [K in Key]: infer Listed } ? (N extends keyof Listed ? (Listed[N] extends readonly (infer F)[] | undefined ? F : never) : never) : never;
type ModelOptionsOf<O, N> = O extends { readonly models: infer Models } ? (N extends keyof Models ? Models[N] : {}) : {};
type RestrictedOf<O, N> = ModelOptionsOf<O, N> extends { readonly restricted: readonly (infer F)[] } ? F : never;
type UnreadableOf<O, N> = ModelOptionsOf<O, N> extends { readonly relations: infer Relations } ? { [R in keyof Relations]: Relations[R] extends { readonly mayBeUnreadable: true } ? R : never }[keyof Relations] : never;
/** Fields with a `/// @clientdb.omit` comment in schema.prisma. */
type CommentOmitted<M extends PrismaModel> = Extract<M["fields"][number], { readonly documentation: `${string}@clientdb.omit${string}` }>["name"];
type OmittedOf<O, N, M extends PrismaModel = PrismaModel> = ListedOf<O, "omit", N> | CommentOmitted<M>;

type SecretWord = "token" | "secret" | "hash" | "password" | "salt" | "key";
type LooksSecret<F extends string> = Lowercase<F> extends `${string}${SecretWord}${string}` ? true : false;
/** `Model.field` keys of synced columns that look secret and are neither omitted, restricted nor listed in `notSecret`. */
type UndecidedSecrets<D extends PrismaDatamodel, O> = {
  [N in Exclude<Kept<D, O>, ServerOnlyOf<O>>]: {
    [F in ScalarFieldName<D, N>]: LooksSecret<F> extends true
      ? F extends OmittedOf<O, N, ModelNamed<D, N>> | ListedOf<O, "notSecret", N> | RestrictedOf<O, N> | "id"
        ? never
        : `${N}.${F}`
      : never;
  }[ScalarFieldName<D, N>];
}[Exclude<Kept<D, O>, ServerOnlyOf<O>>];
/** A type error naming the undecided columns (the runtime check names them too). */
type SecretCheck<D extends PrismaDatamodel, O> = [UndecidedSecrets<D, O>] extends [never] ? unknown : { readonly "add these columns to omit or sync": UndecidedSecrets<D, O> };

/** The fields that identify a row when its key isn't a single `id` column (`idFromOf`). */
type IdFromOf<M extends PrismaModel> = (
  M["primaryKey"] extends { readonly fields: readonly (infer Key)[] } ? Key : Extract<M["fields"][number], { readonly isId: true }>["name"]
) extends infer Key
  ? string extends Key
    ? never
    : [Key] extends ["id"]
      ? never
      : Key
  : never;
/**
 * A refused list entry or value, as an object: intersected with the literal it replaces, a message string would make
 * `never`, and the error would name nothing.
 */
type Refused<Message extends string> = { readonly [K in Message]: true };
type SupportedScalarType = "String" | "Int" | "Float" | "BigInt" | "Boolean" | "DateTime" | "Decimal" | "Json";
type ClientDefault = "now" | "uuid" | "cuid" | "ulid" | "nanoid" | GeneratedDefault;
type DefaultFunctionOf<F extends PrismaField> = F["default"] extends { readonly name: infer Name extends string } ? Name : never;
type ListWithoutKey = { readonly kind: "object"; readonly isList: true; readonly relationFromFields: readonly [] };
/** What `fromPrisma` refuses in schema.prisma itself for model N, as the runtime words it (omitting a field fixes most). */
type ModelProblems<D extends PrismaDatamodel, O, N extends string, M extends PrismaModel = ModelNamed<D, N>> =
  | ([M["primaryKey"]] extends [null] ? ([Exclude<M["fields"][number], { readonly isId: false }>] extends [never] ? `Model ${N} has no primary key` : never) : never)
  | (Extract<M["fields"][number], { readonly name: "id"; readonly isId: true }>["type"] extends infer Type extends string
      ? [Type] extends [never]
        ? never
        : [IdFromOf<M>] extends [never]
          ? Type extends "String"
            ? never
            : `${N}.id: only String ids sync (clients generate ids offline)`
          : never
      : never)
  | {
      [F in Exclude<M["fields"][number], { readonly name: OmittedOf<O, N, M> | "id" }> as F["name"]]: F extends { readonly kind: "scalar"; readonly isList: false }
        ? F["type"] extends SupportedScalarType
          ? DefaultProblem<N, F>
          : `${N}.${F["name"]}: ${F["type"]} fields cannot sync; add it to \`omit\``
        : F extends { readonly kind: "enum" }
          ? DefaultProblem<N, F> | (F["isList"] extends true ? never : EnumProblem<D, F["type"]>)
          : F extends { readonly kind: "object"; readonly type: Kept<D, O>; readonly relationFromFields: readonly [string, string, ...string[]] }
            ? `${N}.${F["name"]}: composite foreign keys are not supported`
            : F extends ListWithoutKey & { readonly type: Kept<D, O> }
              ? ManyToManyProblem<D, O, N, F>
              : never;
    }[Exclude<M["fields"][number], { readonly name: OmittedOf<O, N, M> | "id" }>["name"]];
type DefaultProblem<N extends string, F extends PrismaField> = F["isUpdatedAt"] extends true
  ? never
  : DefaultFunctionOf<F> extends infer Name extends string
    ? [Name] extends [never]
      ? never
      : Name extends ClientDefault
        ? never
        : `${N}.${F["name"]}: @default(${Name}()) is computed by the database, so clients cannot create rows with it; omit the field or exclude the model`
    : never;
type EnumProblem<D extends PrismaDatamodel, E> =
  Extract<D["enums"][number], { readonly name: E }>["values"][number] extends infer Value
    ? Value extends { readonly name: infer Name; readonly dbName: infer Db extends string }
      ? Db extends Name
        ? never
        : `Enum ${E & string}: @map on enum values is not supported`
      : never
    : never;
type ManyToManyProblem<D extends PrismaDatamodel, O, N extends string, F extends PrismaField> =
  Extract<ModelNamed<D, F["type"]>["fields"][number], ListWithoutKey & { readonly relationName: F["relationName"] }> extends infer Other extends PrismaField
    ? [Other] extends [never]
      ? never
      : string extends F["name"] | Other["name"]
        ? never
        : Other["name"] extends OmittedOf<O, F["type"], ModelNamed<D, F["type"]>>
        ? never
        : `${N}.${F["name"]} ↔ ${F["type"]}.${Other["name"]} is an implicit many-to-many relation clientdb can't sync: make the join table a model, or omit the list fields`
    : never;
type DatamodelProblems<D extends PrismaDatamodel, O> = { [N in Kept<D, O>]: ModelProblems<D, O, N> }[Kept<D, O>];
/** A type error naming what can't sync in schema.prisma (the runtime refuses each too). */
type DatamodelCheck<D extends PrismaDatamodel, O> = [DatamodelProblems<D, O>] extends [never] ? unknown : { readonly "fix these in schema.prisma or omit them": DatamodelProblems<D, O> };
/** Without options, the datamodel argument carries the checks the options would. */
type BareDatamodelCheck<D extends PrismaDatamodel, O> = [keyof O] extends [never] ? SecretCheck<D, O> & DatamodelCheck<D, O> : unknown;

/** A single `id` column of type `String` (not `@db.Uuid`): it can hold `<prefix>_<UUIDv7>`. */
type PrefixableId<M extends PrismaModel> = M["primaryKey"] extends { readonly fields: readonly [unknown, unknown, ...unknown[]] }
  ? false
  : Extract<M["fields"][number], { readonly name: "id"; readonly isId: true; readonly type: "String" }> extends infer Id extends PrismaField
    ? [Id] extends [never]
      ? false
      : Id["nativeType"] extends readonly ["Uuid", ...unknown[]]
        ? false
        : true
    : false;

/** The relation field on the other model that holds the foreign key of back relation `B`. */
type ForeignKeySideOf<D extends PrismaDatamodel, B extends PrismaField> = Extract<ForeignKeyRelations<ModelNamed<D, B["type"]>>, { readonly relationName: B["relationName"] }>["name"];

type RelationCheck<D extends PrismaDatamodel, O, N extends string, R extends string, Options> =
  Extract<ForeignKeyRelations<ModelNamed<D, N>>, { readonly name: R }> extends infer Relation extends PrismaField
    ? [Relation] extends [never]
      ? Extract<BackRelations<ModelNamed<D, N>>, { readonly name: R }> extends infer Back extends PrismaField
        ? [Back] extends [never]
          ? `${N} has no relation "${R}"`
          : `${N}.${R} doesn't hold the foreign key: set its options on ${Back["type"]}.${ForeignKeySideOf<D, Back>}`
        : never
      : Relation["type"] extends Kept<D, O>
        ? ForeignKeyRelationCheck<Options>
        : `${N}.${R} points at ${Relation["type"]}, which is excluded`
    : never;

/** Unknown keys in the options of relation `R` (inferred options skip excess property checks). */
type ForeignKeyRelationCheck<Options> = {
  readonly [K in keyof Options]: K extends keyof PrismaRelationOptions ? Options[K] : `unknown option "${K & string}" (relations take eager and mayBeUnreadable)`;
};

type ArchiveColumn<M extends PrismaModel, Name extends string, Type extends string> = Extract<
  M["fields"][number],
  { readonly name: Name; readonly kind: "scalar"; readonly type: Type; readonly isRequired: false; readonly isList: false }
>;
/** The archive columns model M lacks, as schema.prisma would declare them. */
type MissingArchiveColumns<M extends PrismaModel> =
  | ([ArchiveColumn<M, "archivedAt", "DateTime">] extends [never] ? "archivedAt DateTime?" : never)
  | ([ArchiveColumn<M, "archivedBy", "String">] extends [never] ? "archivedBy String?" : never);

/** An object, not a message string: `true & "…"` would be `never`, and the error would name nothing. */
type ArchivableCheck<D extends PrismaDatamodel, O, N extends string, Option> = Option extends true
  ? [MissingArchiveColumns<ModelNamed<D, N>>] extends [infer Missing extends string]
    ? [Missing] extends [never]
      ? [HiddenArchiveColumns<D, O, N>] extends [never]
        ? Option
        : { readonly [Column in HiddenArchiveColumns<D, O, N>]: true }
      : { readonly [Column in Missing as `archivable needs ${Column} in schema.prisma`]: true }
    : Option
  : Option;
/** Archive columns omitted or restricted: every reader needs them to hide archived rows. */
type HiddenArchiveColumns<D extends PrismaDatamodel, O, N extends string> =
  | (Extract<OmittedOf<O, N, ModelNamed<D, N>>, "archivedAt" | "archivedBy"> extends infer Column extends string ? `${N}.${Column} is omitted, but every reader needs it to hide archived rows` : never)
  | (Extract<RestrictedOf<O, N>, "archivedAt" | "archivedBy"> extends infer Column extends string ? `${N}.${Column} is restricted, but every reader needs it to hide archived rows` : never);

/** Restricted fields must be plain fields that sync and don't identify the row. */
type RestrictedCheck<D extends PrismaDatamodel, O, N extends string, List> = { readonly [I in keyof List]: RestrictedFieldCheck<D, O, N, List[I]> };
type RestrictedFieldCheck<D extends PrismaDatamodel, O, N extends string, F> = F extends "id" | IdFromOf<ModelNamed<D, N>>
  ? Refused<`${N}.${F & string} identifies the row, so it can't be restricted`>
  : F extends OmittedOf<O, N, ModelNamed<D, N>>
    ? Refused<`${N}.${F & string} is also omitted; pick one (omit keeps it on the server, restricted sends it to some viewers)`>
    : Extract<ForeignKeyRelations<ModelNamed<D, N>>, { readonly type: Kept<D, O>; readonly relationFromFields: readonly [F] }> extends infer Relation extends PrismaField
      ? [Relation] extends [never]
        ? F
        : Refused<`${F & string} is the key of the relation "${Relation["name"]}"; only plain fields can be restricted`>
      : F;

/** Each field of each key must be a scalar field of model N (relation fields hold no column). */
type UniqueCheck<D extends PrismaDatamodel, N extends string, Option> = { readonly [I in keyof Option]: UniqueKeyCheck<D, N, Option[I]> };
type UniqueKeyCheck<D extends PrismaDatamodel, N extends string, Key> = {
  readonly [J in keyof Key]: Key[J] extends ScalarFieldName<D, N> ? Key[J] : Refused<`${N} has no scalar field "${Key[J] & string}"`>;
};

type ModelOptionsCheck<D extends PrismaDatamodel, O, N extends string, Options> = {
  readonly [K in keyof Options]: K extends "id"
    ? PrefixableId<ModelNamed<D, N>> extends true
      ? Options[K]
      : `${N}'s id can't take a prefix: it needs a single String id column without @db.Uuid`
    : K extends "relations"
      ? { readonly [R in keyof Options[K]]: RelationCheck<D, O, N, R & string, Options[K][R]> }
      : K extends "archivable"
        ? ArchivableCheck<D, O, N, Options[K]>
        : K extends "unique"
          ? UniqueCheck<D, N, Options[K]>
          : K extends "restricted"
            ? RestrictedCheck<D, O, N, Options[K]>
            : K extends "load"
              ? N extends ServerOnlyOf<O>
                ? Refused<`${N} is serverOnly, so it never loads on clients`>
                : Options[K]
            : `unknown option "${K & string}" (models take load, id, restricted, archivable, relations and unique)`;
};

type ModelsCheck<D extends PrismaDatamodel, O, Models> = {
  readonly [N in keyof Models]: N extends Kept<D, O>
    ? ModelOptionsCheck<D, O, N, Models[N]>
    : N extends PrismaModelName<D>
      ? `${N} doesn't sync (not in sync, or excluded), so it takes no options`
      : `"${N & string}" is not a Prisma model`;
};

/** `omit` and `notSecret` keys. Inferred options skip excess property checks, so a typo next to a valid key needs this. */
type ListingCheck<D extends PrismaDatamodel, O, Option extends string, Listing> = {
  readonly [N in keyof Listing]: N extends Kept<D, O>
    ? Option extends "omit"
      ? OmitCheck<D, N, Listing[N]>
      : Listing[N]
    : N extends PrismaModelName<D>
      ? `${N} doesn't sync, so it takes no ${Option}`
      : `"${N & string}" is not a Prisma model`;
};
/** Fields that identify the row can't be omitted. */
type OmitCheck<D extends PrismaDatamodel, N extends string, List> = {
  readonly [I in keyof List]: List[I] extends IdFromOf<ModelNamed<D, N>> ? Refused<`${N}.${List[I] & string} is part of the primary key`> : List[I];
};
type SyncCheck<O, List> = List extends readonly []
  ? "list at least one model (an empty list would sync nothing)"
  : { readonly [I in keyof List]: List[I] extends ServerOnlyOf<O> ? Refused<`"${List[I] & string}" is also serverOnly; pick one (sync sends it to devices, serverOnly keeps it on the server for rules)`> : List[I] };
type ExcludeCheck<O, List> = {
  readonly [I in keyof List]: List[I] extends ServerOnlyOf<O> ? Refused<`"${List[I] & string}" is also serverOnly; pick one (exclude removes it, serverOnly keeps it for rules)`> : List[I];
};

/** Type errors, on the offending key, for unknown options and for `models`, `omit` and `notSecret` entries naming unknown or unsynced models, fields or relations. */
type OptionsCheck<D extends PrismaDatamodel, O> = {
  readonly [K in keyof O]: K extends "models"
    ? ModelsCheck<D, O, O[K]>
    : K extends "omit" | "notSecret"
      ? ListingCheck<D, O, K, O[K]>
      : K extends "exclude" | "syncAuthModels"
        ? O extends { readonly sync: readonly unknown[] }
          ? `${K & string} can't be combined with sync: sync lists every model that syncs (auth models included), so list only those`
          : K extends "exclude"
            ? ExcludeCheck<O, O[K]>
            : O[K]
        : K extends "sync"
          ? SyncCheck<O, O[K]>
          : K extends "viewer"
            ? O[K] extends Kept<D, O>
              ? O[K]
              : Refused<`"${O[K] & string}" is not a synced model`>
            : K extends keyof FromPrismaOptions<D>
              ? O[K]
              : `unknown option "${K & string}" (${OPTION_LIST})`;
};

type OPTION_LIST = "fromPrisma takes sync, exclude, syncAuthModels, serverOnly, omit, notSecret, viewer, claims and models";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type EnumValues<D extends PrismaDatamodel, N> = Extract<D["enums"][number], { readonly name: N }>["values"][number]["name"];
type ScalarType<D extends PrismaDatamodel, F extends PrismaField> = F["kind"] extends "enum"
  ? EnumValues<D, F["type"]>
  : F["type"] extends "String" | "Decimal"
    ? string
    : F["type"] extends "Int" | "Float" | "BigInt" | "DateTime"
      ? number
      : F["type"] extends "Boolean"
        ? boolean
        : F["type"] extends "Json"
          ? JsonValue
          : never;

/** `@default(autoincrement())`, `sequence()` and `dbgenerated(…)`: filled in by the database. */
type IsGenerated<F extends PrismaField> = F["default"] extends { readonly name: GeneratedDefault } ? true : false;
type GeneratedDefault = "autoincrement" | "sequence" | "dbgenerated";

type FieldFor<D extends PrismaDatamodel, F extends PrismaField, Restricted extends boolean> = Field<
  F["isList"] extends true ? ScalarType<D, F>[] : ScalarType<D, F>,
  F["isRequired"] extends true ? false : true,
  IsGenerated<F> extends true ? false : F["hasDefaultValue"] extends true ? true : F["isUpdatedAt"] extends true ? true : false,
  IsGenerated<F>,
  Restricted
>;

type FieldsFor<D extends PrismaDatamodel, M extends PrismaModel, Omitted, Restricted> = {
  [F in Exclude<ScalarFields<M>, { readonly name: Omitted | "id" }> as F["name"]]: FieldFor<D, F, F["name"] extends Restricted ? true : false>;
} & { id: Field<string, false, true> };

/** The relations of model N as `t.belongsTo` would declare them: one per foreign key to a kept model. */
type DeclaredRelationsFor<D extends PrismaDatamodel, O, N extends string> = {
  [R in ForeignKeyRelations<ModelNamed<D, N>> as R["type"] extends Kept<D, O> ? R["name"] : never]: BelongsTo<
    Uncapitalize<R["type"]>,
    BackRelation<D, R>,
    ForeignKeyOf<R>,
    ForeignKeyNullable<ModelNamed<D, N>, ForeignKeyOf<R>>,
    undefined,
    R["name"] extends UnreadableOf<O, N> ? true : false
  >;
};

type ModelsFor<D extends PrismaDatamodel, O> = {
  [N in Kept<D, O> as Uncapitalize<N>]: ModelDef<
    Uncapitalize<N>,
    FieldsFor<D, ModelNamed<D, N>, OmittedOf<O, N, ModelNamed<D, N>>, RestrictedOf<O, N>>,
    N extends ServerOnlyOf<O> ? true : false,
    DeclaredRelationsFor<D, O, N>,
    PrismaUniqueKeys<ModelNamed<D, N>, O, N>
  >;
};

/** `@unique` fields, `@@unique` keys and the `unique` option's keys, each as `UniqueKeyName`. */
type PrismaUniqueKeys<M extends PrismaModel, O, N> =
  | Extract<ScalarFields<M>, { readonly isUnique: true }>["name"]
  | (M extends { readonly uniqueIndexes: readonly (infer Index)[] } ? (Index extends { readonly fields: infer Key } ? UniqueKeyName<Key> : never) : never)
  | (ModelOptionsOf<O, N> extends { readonly unique: readonly (infer Key)[] } ? UniqueKeyName<Key> : never);

type BackRelation<D extends PrismaDatamodel, R extends PrismaField> = Extract<
  ModelNamed<D, R["type"]>["fields"][number],
  { readonly kind: "object"; readonly relationName: R["relationName"]; readonly relationFromFields: readonly [] }
>["name"];

type EdgeFor<D extends PrismaDatamodel, O, N extends string, R> = R extends PrismaField
  ? R["type"] extends Kept<D, O>
    ? Edge<Uncapitalize<N>, ForeignKeyOf<R>, Uncapitalize<R["type"]>, R["name"], BackRelation<D, R>, ForeignKeyNullable<ModelNamed<D, N>, ForeignKeyOf<R>>>
    : never
  : never;

type EdgesFor<D extends PrismaDatamodel, O> = { [N in Kept<D, O>]: EdgeFor<D, O, N, ForeignKeyRelations<ModelNamed<D, N>>> }[Kept<D, O>];

type ViewerFor<D extends PrismaDatamodel, O> = O extends { readonly viewer: infer V extends string } ? Uncapitalize<V> : "user" extends keyof ModelsFor<D, O> ? "user" : never;

export type PrismaSchema<D extends PrismaDatamodel, O = {}> = Schema<ModelsFor<D, O>, readonly EdgesFor<D, O>[], ViewerFor<D, O>, ClaimsOf<O>>;

/* ------------------------------------------------------------------------------------------------
 * Runtime
 * ---------------------------------------------------------------------------------------------- */

type PrismaDefault = { readonly kind: "now" } | { readonly kind: "uuid" } | { readonly kind: "generated" } | { readonly kind: "value"; readonly value: unknown };

const GENERATED_DEFAULTS: readonly string[] = ["autoincrement", "sequence", "dbgenerated"] satisfies readonly GeneratedDefault[];
/** Every option of each level, checked against its type (a missing or unknown key is a type error). */
const optionKeys = <T>(keys: Record<keyof T, true>) => new Set(Object.keys(keys));
const TOP_LEVEL_OPTIONS = optionKeys<FromPrismaOptions<PrismaDatamodel>>({ sync: true, exclude: true, syncAuthModels: true, serverOnly: true, omit: true, notSecret: true, viewer: true, claims: true, models: true });
const OPTION_LIST: OPTION_LIST = "fromPrisma takes sync, exclude, syncAuthModels, serverOnly, omit, notSecret, viewer, claims and models";

/** See `ClientdbModel`. */
export function isClientdbModel(prismaModel: Pick<PrismaModel, "name" | "dbName">): boolean {
  return prismaModel.dbName?.startsWith("clientdb_") === true || prismaModel.name.startsWith("Clientdb");
}
const MODEL_OPTIONS = optionKeys<PrismaModelOptions>({ load: true, id: true, restricted: true, relations: true, archivable: true, unique: true });
const ARCHIVE_COLUMNS = [
  ["archivedAt", "DateTime"],
  ["archivedBy", "String"],
] as const;
const RELATION_OPTIONS = optionKeys<PrismaRelationOptions>({ eager: true, mayBeUnreadable: true });

/** The name of a `@default(fn())`, or null for literal defaults. */
function defaultFunction(field: PrismaField): string | null {
  const value = field.default;
  return value && typeof value === "object" && !Array.isArray(value) && "name" in value ? (value as { name: string }).name : null;
}

function defaultValue(prismaModel: PrismaModel, field: PrismaField): PrismaDefault {
  const value = field.default;
  const name = defaultFunction(field);
  if (name !== null) {
    if (name === "now") return { kind: "now" };
    if (name === "uuid" || name === "cuid" || name === "ulid" || name === "nanoid") return { kind: "uuid" };
    if (GENERATED_DEFAULTS.includes(name)) return { kind: "generated" };
    throw new Error(`${prismaModel.name}.${field.name}: @default(${name}()) is computed by the database, so clients cannot create rows with it; omit the field or exclude the model`);
  }
  if (field.type === "DateTime" && typeof value === "string") return { kind: "value", value: Date.parse(value) };
  if (field.type === "BigInt" && typeof value === "string") return { kind: "value", value: Number(value) };
  if (field.type === "Json" && typeof value === "string") return { kind: "value", value: JSON.parse(value) };
  return { kind: "value", value };
}

function scalarField(datamodel: PrismaDatamodel, prismaModel: PrismaModel, prismaField: PrismaField): AnyField {
  let field: AnyField;
  if (prismaField.isList) field = t.json();
  else if (prismaField.kind === "enum") {
    const prismaEnum = datamodel.enums.find((candidate) => candidate.name === prismaField.type)!;
    if (prismaEnum.values.some((value) => value.dbName && value.dbName !== value.name)) throw new Error(`Enum ${prismaEnum.name}: @map on enum values is not supported`);
    field = t.enum(prismaEnum.values.map((value) => value.name) as [string, ...string[]]);
  } else {
    switch (prismaField.type) {
      case "String":
        field = prismaField.nativeType?.[0] === "Uuid" ? t.uuid() : t.string();
        break;
      case "Int":
      case "Float":
      case "BigInt":
        field = t.number();
        break;
      case "Boolean":
        field = t.boolean();
        break;
      case "DateTime":
        field = t.timestamp();
        break;
      case "Decimal":
        field = t.decimal();
        break;
      case "Json":
        field = t.json();
        break;
      default:
        throw new Error(`${prismaModel.name}.${prismaField.name}: ${prismaField.type} fields cannot sync; add it to \`omit\``);
    }
  }
  if (!prismaField.isRequired) field = field.nullable();
  if (prismaField.isUnique) field = field.unique();
  if (prismaField.isUpdatedAt) return (field as never as Field<number>).updatedAt();
  if (!prismaField.hasDefaultValue) return field;
  const fieldDefault = defaultValue(prismaModel, prismaField);
  if (fieldDefault.kind === "now") return (field as never as Field<number>).defaultNow();
  if (fieldDefault.kind === "uuid") return (field as never as Field<string>).defaultUuid();
  if (fieldDefault.kind === "generated") return (field as never as Field<unknown>).generated();
  return field.default(fieldDefault.value as never);
}

const SECRET = /token|secret|hash|password|salt|key/i;

/** Columns whose values change shape on clients: `BigInt` → number (exact up to 2^53), `cuid()`/`ulid()`/`nanoid()` → UUIDv7. */
function conversions(models: readonly PrismaModel[]): string[] {
  const bigints: string[] = [];
  const ids: string[] = [];
  for (const prismaModel of models) {
    for (const field of prismaModel.fields) {
      if (field.kind !== "scalar") continue;
      if (field.type === "BigInt") bigints.push(`${prismaModel.name}.${field.name}`);
      const name = defaultFunction(field);
      if (name === "cuid" || name === "ulid" || name === "nanoid") ids.push(`${prismaModel.name}.${field.name}`);
    }
  }
  return [
    ...(bigints.length ? [`BigInt columns sync as numbers, exact up to 2^53 (${bigints.join(", ")})`] : []),
    ...(ids.length ? [`cuid()/ulid()/nanoid() columns get UUIDv7 values from clients (${ids.join(", ")})`] : []),
  ];
}

let conversionsReported = false;

/** Once per process, on the server in development: the columns whose values change shape on clients. */
function reportConversions(models: readonly PrismaModel[]) {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (conversionsReported || env?.NODE_ENV === "production" || "window" in globalThis) return;
  conversionsReported = true;
  const notes = conversions(models);
  if (notes.length) console.warn(`clientdb: ${notes.join("; ")}.`);
}

type Listing = Readonly<Record<string, readonly string[] | undefined>>;

/**
 * The clientdb schema of a Prisma datamodel: models (camelCase keys, like Prisma Client), fields with their
 * nullability, defaults, `@unique` and database-generated values, ids (composite keys become a virtual `id`), and
 * relations from foreign keys with their back-relations as inverses and Prisma's referential actions as `onDelete`.
 * `models` adds what schema.prisma can't say: load modes, id prefixes, restricted fields, archiving and relation options.
 */
export function fromPrisma<const D extends PrismaDatamodel, const O extends FromPrismaOptions<D> = {}>(
  datamodel: D & BareDatamodelCheck<D, O>,
  options?: O & SecretCheck<D, O> & DatamodelCheck<D, O> & OptionsCheck<D, O>,
): PrismaSchema<D, O> {
  for (const key of Object.keys(options ?? {})) {
    if (key === "include") throw new Error(`fromPrisma: there is no "include" option. To sync only some models, list them in \`sync\`; to sync auth models such as Session, list them in \`syncAuthModels\``);
    if (!TOP_LEVEL_OPTIONS.has(key)) throw new Error(`fromPrisma: unknown option "${key}" (${OPTION_LIST})`);
  }
  const appModels = datamodel.models.filter((candidate) => !isClientdbModel(candidate));
  const internal = new Set(datamodel.models.filter(isClientdbModel).map((candidate) => candidate.name));
  const known = (name: string) => appModels.some((candidate) => candidate.name === name);
  /** A model name an option lists: an app model, or a clear error. */
  const check = (option: string, name: string) => {
    if (internal.has(name)) throw new Error(`${option}: ${name} is clientdb's own table (or an earlier version's), never an app model; leave it out of the options`);
    if (!known(name)) throw new Error(`${option}: unknown model "${name}"`);
  };
  if (options?.sync && options.exclude) throw new Error("fromPrisma: pick sync or exclude: sync lists the models that sync, exclude the ones that don't");
  if (options?.sync && options.syncAuthModels) throw new Error("fromPrisma: syncAuthModels can't be combined with sync: list the auth models in sync");
  const serverOnly = new Set<string>(options?.serverOnly ?? []);
  for (const name of serverOnly) check("serverOnly", name);
  for (const name of options?.syncAuthModels ?? []) {
    check("syncAuthModels", name);
    if (!(AUTH_MODELS as readonly string[]).includes(name)) throw new Error(`syncAuthModels: ${name} isn't an auth model (${AUTH_MODELS.join(", ")}); it syncs without being listed`);
  }
  const excluded = new Set<string>(appModels.map((candidate) => candidate.name));
  if (options?.sync) {
    if (options.sync.length === 0) throw new Error("sync: list at least one model (an empty list would sync nothing)");
    for (const name of options.sync) {
      check("sync", name);
      if (serverOnly.has(name)) throw new Error(`sync: "${name}" is also serverOnly; pick one (sync sends it to devices, serverOnly keeps it on the server for rules)`);
      excluded.delete(name);
    }
    for (const name of serverOnly) excluded.delete(name);
  } else {
    for (const name of excluded) if (!(AUTH_MODELS as readonly string[]).includes(name) || options?.syncAuthModels?.includes(name as never)) excluded.delete(name);
    for (const name of options?.exclude ?? []) {
      check("exclude", name);
      if (serverOnly.has(name)) throw new Error(`serverOnly: "${name}" is also excluded; pick one (exclude removes it, serverOnly keeps it for rules)`);
      excluded.add(name);
    }
  }
  for (const name of internal) excluded.add(name);
  if (options?.viewer && (excluded.has(options.viewer) || !known(options.viewer))) throw new Error(`viewer: "${options.viewer}" is not a synced model`);
  const omit = (options?.omit ?? {}) as Listing;
  const notSecret = (options?.notSecret ?? {}) as Listing;
  for (const [option, listing] of [["omit", omit], ["notSecret", notSecret]] as const) {
    for (const name of Object.keys(listing)) {
      check(option, name);
      if (excluded.has(name)) throw new Error(`${option}: ${name} doesn't sync, so it takes no ${option}`);
    }
  }
  for (const [name, fields] of Object.entries(notSecret)) {
    const prismaModel = appModels.find((candidate) => candidate.name === name)!;
    for (const field of fields ?? []) {
      if (!prismaModel.fields.some((candidate) => candidate.name === field && (candidate.kind === "scalar" || candidate.kind === "enum"))) throw new Error(`notSecret: ${name} has no field "${field}"`);
    }
  }
  const modelOptions = (options?.models ?? {}) as Readonly<Record<string, PrismaModelOptions | undefined>>;
  for (const name of Object.keys(modelOptions)) {
    if (internal.has(name)) check("models", name);
    if (!known(name)) throw new Error(`models: "${name}" is not a Prisma model`);
    if (excluded.has(name)) throw new Error(`models: ${name} doesn't sync (${options?.sync ? "it isn't in sync" : "it's excluded"}), so it takes no options`);
    for (const key of Object.keys(modelOptions[name] ?? {})) {
      if (!MODEL_OPTIONS.has(key)) throw new Error(`models.${name}: unknown option "${key}" (models take load, id, restricted, archivable, relations and unique)`);
    }
  }
  const kept = datamodel.models.filter((candidate) => !excluded.has(candidate.name));
  checkImplicitManyToMany(kept, omit);

  const models: Record<string, Model> = {};
  for (const prismaModel of kept) {
    const settings = modelOptions[prismaModel.name] ?? {};
    const omitted = new Set([...(omit[prismaModel.name] ?? []), ...prismaModel.fields.filter((field) => field.documentation?.includes("@clientdb.omit")).map((field) => field.name)]);
    for (const name of omitted) {
      const field = prismaModel.fields.find((candidate) => candidate.name === name);
      if (!field) throw new Error(`omit: ${prismaModel.name} has no field "${name}"`);
      if (field.kind === "object" && !isManyToMany(datamodel.models, field)) throw new Error(`omit: ${prismaModel.name}.${name} is a relation; only fields and implicit many-to-many relations can be omitted (exclude the other model instead)`);
    }
    const idFrom = idFromOf(prismaModel);
    for (const key of idFrom ?? []) if (omitted.has(key)) throw new Error(`omit: ${prismaModel.name}.${key} is part of the primary key`);
    const restricted = restrictedFields(prismaModel, settings.restricted ?? [], omitted, idFrom);
    const archivable = settings.archivable === true;
    if (archivable) checkArchiveColumns(prismaModel, omitted, restricted);
    const relationsByKey = relationsOf(prismaModel, kept, settings.relations ?? {});
    const declared: Record<string, AnyField | BelongsTo<string, string, string, boolean, OnDelete | undefined, boolean>> = {};
    if (settings.id) declared.id = prefixedId(prismaModel, idFrom, settings.id.prefix);
    for (const field of prismaModel.fields) {
      if ((field.kind !== "scalar" && field.kind !== "enum") || field.name === "id" || omitted.has(field.name)) continue;
      // model() adds the archive fields of an archivable model itself.
      if (archivable && (field.name === "archivedAt" || field.name === "archivedBy")) continue;
      const relation = relationsByKey.get(field.name);
      if (!relation) {
        const scalar = scalarField(datamodel, prismaModel, field);
        declared[field.name] = restricted.has(field.name) ? scalar.restricted() : scalar;
        continue;
      }
      if (restricted.has(field.name)) throw new Error(`models.${prismaModel.name}.restricted: ${field.name} is the key of the relation "${relation.name}"; only plain fields can be restricted`);
      const belongsTo = t.belongsTo(relation.target, {
        inverse: relation.inverse,
        foreignKey: field.name,
        onDelete: relation.onDelete,
        ...(relation.eager ? { eager: true } : {}),
      });
      const unreadable = relation.mayBeUnreadable ? belongsTo.mayBeUnreadable() : belongsTo;
      declared[relation.name] = relation.nullable ? unreadable.nullable() : unreadable;
    }
    if (settings.load !== undefined && serverOnly.has(prismaModel.name)) throw new Error(`models.${prismaModel.name}.load: ${prismaModel.name} is serverOnly, so it never loads on clients`);
    // Plain fields are `.unique()`; unique keys of several fields, or of a relation's key, are model keys.
    const synced = new Set(prismaModel.fields.filter((field) => !omitted.has(field.name)).map((field) => field.name));
    for (const key of settings.unique ?? []) for (const name of key) if (!prismaModel.fields.some((field) => field.name === name && (field.kind === "scalar" || field.kind === "enum"))) throw new Error(`models.${prismaModel.name}.unique: ${prismaModel.name} has no field "${name}"`);
    const unique = [
      ...prismaModel.fields.filter((field) => field.isUnique && relationsByKey.has(field.name)).map((field) => [field.name]),
      ...(prismaModel.uniqueIndexes ?? []).map((index) => [...index.fields]),
      ...(settings.unique ?? []).map((key) => [...key]),
    ].filter((key) => key.every((name) => synced.has(name)));
    models[modelKey(prismaModel.name)] = model(declared as never, {
      ...(settings.load !== undefined ? { load: settings.load } : {}),
      ...(unique.length ? { unique } : {}),
      ...(serverOnly.has(prismaModel.name) ? { serverOnly: true } : {}),
      ...(archivable ? { archivable: true } : {}),
      ...(idFrom ? { idFrom } : {}),
    } as never);
  }

  reportConversions(
    kept
      .filter((prismaModel) => !serverOnly.has(prismaModel.name))
      .map((prismaModel) => ({ ...prismaModel, fields: prismaModel.fields.filter((field) => field.name in models[modelKey(prismaModel.name)]!.columns) })),
  );
  checkSecrets(kept.filter((prismaModel) => !serverOnly.has(prismaModel.name)), omit, notSecret, modelOptions);

  const built = createSchema(models as never, { ...(options?.viewer ? { viewer: modelKey(options.viewer) } : {}), ...(options?.claims ? { claims: options.claims } : {}) } as never);
  // Rows live in Prisma's tables: the engine reads this mapping from the schema its permissions were made from.
  return withStorage(built, prismaMapping(datamodel, built)) as never;
}

function restrictedFields(prismaModel: PrismaModel, listed: readonly string[], omitted: ReadonlySet<string>, idFrom: readonly string[] | null): Set<string> {
  const option = `models.${prismaModel.name}.restricted`;
  for (const name of listed) {
    if (!prismaModel.fields.some((field) => field.name === name && (field.kind === "scalar" || field.kind === "enum"))) throw new Error(`${option}: ${prismaModel.name} has no field "${name}"`);
    if (name === "id" || idFrom?.includes(name)) throw new Error(`${option}: ${prismaModel.name}.${name} identifies the row, so it can't be restricted`);
    if (omitted.has(name)) throw new Error(`${option}: ${prismaModel.name}.${name} is also omitted; pick one (omit keeps it on the server, restricted sends it to some viewers)`);
  }
  return new Set(listed);
}

/** An archivable model stores `archive()` in nullable `archivedAt DateTime?` and `archivedBy String?` columns, synced to every reader. */
function checkArchiveColumns(prismaModel: PrismaModel, omitted: ReadonlySet<string>, restricted: ReadonlySet<string>) {
  const option = `models.${prismaModel.name}.archivable`;
  const missing = ARCHIVE_COLUMNS.filter(([name, type]) => {
    const field = prismaModel.fields.find((candidate) => candidate.name === name);
    return !field || field.kind !== "scalar" || field.type !== type || field.isRequired || field.isList;
  }).map(([name, type]) => `${name} ${type}?`);
  if (missing.length) {
    throw new Error(`${option}: ${prismaModel.name} can't be archivable without the column${missing.length > 1 ? "s" : ""} ${missing.join(" and ")}: add ${missing.length > 1 ? "them" : "it"} to schema.prisma`);
  }
  for (const [name] of ARCHIVE_COLUMNS) {
    if (omitted.has(name)) throw new Error(`${option}: ${prismaModel.name}.${name} is omitted, but every reader needs it to hide archived rows`);
    if (restricted.has(name)) throw new Error(`${option}: ${prismaModel.name}.${name} is restricted, but every reader needs it to hide archived rows`);
  }
}

/** `id: t.uuid({ prefix }).id()`, for a single String `id` column that can hold `<prefix>_<UUIDv7>`. */
function prefixedId(prismaModel: PrismaModel, idFrom: readonly string[] | null, prefix: string): AnyField {
  const id = prismaModel.fields.find((field) => field.name === "id");
  if (idFrom || !id || id.nativeType?.[0] === "Uuid") {
    throw new Error(`models.${prismaModel.name}.id: ${prismaModel.name}'s id can't take a prefix: it needs a single String id column without @db.Uuid`);
  }
  return t.uuid({ prefix }).id();
}

/** Every synced column whose name looks secret must be omitted, restricted or declared `notSecret`. */
function checkSecrets(synced: readonly PrismaModel[], omit: Listing, notSecret: Listing, modelOptions: Readonly<Record<string, PrismaModelOptions | undefined>>) {
  const undecided: string[] = [];
  for (const prismaModel of synced) {
    const decided = new Set([...(omit[prismaModel.name] ?? []), ...(notSecret[prismaModel.name] ?? []), ...(modelOptions[prismaModel.name]?.restricted ?? [])]);
    for (const field of prismaModel.fields) {
      if ((field.kind !== "scalar" && field.kind !== "enum") || field.name === "id" || !SECRET.test(field.name)) continue;
      if (decided.has(field.name) || field.documentation?.includes("@clientdb.omit")) continue;
      undecided.push(`${prismaModel.name}.${field.name}`);
    }
  }
  if (undecided.length === 0) return;
  const one = undecided.length === 1;
  throw new Error(
    `fromPrisma: ${undecided.join(", ")} ${one ? "looks" : "look"} secret (the name matches ${SECRET}). ` +
      `Add ${one ? "it" : "each"} to \`omit\` to keep it on the server, to \`models.<Model>.restricted\` to send it only to viewers a field rule allows, or to \`notSecret\` to send it to clients (or add \`/// @clientdb.omit\` above it in schema.prisma).`,
  );
}

interface PrismaRelation {
  readonly name: string;
  readonly target: string;
  readonly inverse: string;
  readonly nullable: boolean;
  readonly eager: boolean;
  readonly mayBeUnreadable: boolean;
  readonly onDelete: OnDelete;
}

/**
 * Prisma's referential action as clientdb's `onDelete`: Cascade cascades, SetNull clears the key, everything else
 * restricts. Without one, Prisma's default: SetNull when optional, Restrict when required.
 */
function prismaOnDelete(relationOnDelete: string | null, nullable: boolean): OnDelete {
  if (relationOnDelete === "Cascade") return "cascade";
  if (relationOnDelete === "SetNull" || (relationOnDelete === null && nullable)) return "setNull";
  return "restrict";
}

/**
 * The relations of `prismaModel` to kept models, by foreign key, with their back-relations as inverses, Prisma's
 * referential actions as `onDelete`, and the options of `models.<Model>.relations`.
 */
function relationsOf(prismaModel: PrismaModel, kept: readonly PrismaModel[], settings: Readonly<Record<string, PrismaRelationOptions | undefined>>): Map<string, PrismaRelation> {
  const option = `models.${prismaModel.name}.relations`;
  for (const [name, relationOptions] of Object.entries(settings)) {
    const field = prismaModel.fields.find((candidate) => candidate.name === name && candidate.kind === "object");
    if (!field) throw new Error(`${option}: ${prismaModel.name} has no relation "${name}"`);
    if (!field.relationFromFields?.length) {
      const holder = datamodelFieldHoldingKey(kept, field);
      throw new Error(`${option}: ${prismaModel.name}.${name} doesn't hold the foreign key${holder ? `: set its options on ${holder}` : ""}`);
    }
    if (!kept.some((candidate) => candidate.name === field.type)) throw new Error(`${option}: ${prismaModel.name}.${name} points at ${field.type}, which is excluded`);
    for (const key of Object.keys(relationOptions ?? {})) if (!RELATION_OPTIONS.has(key)) throw new Error(`${option}.${name}: unknown option "${key}" (relations take eager and mayBeUnreadable)`);
  }
  const relations = new Map<string, PrismaRelation>();
  for (const field of prismaModel.fields) {
    if (field.kind !== "object" || !field.relationFromFields?.length) continue;
    const parent = kept.find((candidate) => candidate.name === field.type);
    if (!parent) continue;
    if (field.relationFromFields.length > 1) throw new Error(`${prismaModel.name}.${field.name}: composite foreign keys are not supported`);
    const foreignKey = field.relationFromFields[0]!;
    const back = parent.fields.find((candidate) => candidate.kind === "object" && candidate.relationName === field.relationName && !candidate.relationFromFields?.length && candidate !== field);
    if (!back) throw new Error(`${prismaModel.name}.${field.name}: no back-relation on ${parent.name}`);
    if (relations.has(foreignKey)) throw new Error(`${prismaModel.name}.${foreignKey}: the foreign key of more than one relation is not supported`);
    const nullable = !prismaModel.fields.find((candidate) => candidate.name === foreignKey)!.isRequired;
    relations.set(foreignKey, {
      name: field.name,
      target: modelKey(parent.name),
      inverse: back.name,
      nullable,
      eager: settings[field.name]?.eager === true,
      mayBeUnreadable: settings[field.name]?.mayBeUnreadable === true,
      onDelete: prismaOnDelete(field.relationOnDelete, nullable),
    });
  }
  return relations;
}

/**
 * Refuses implicit many-to-many relations between kept models (`teams Team[]` on one side, `links ShareableLink[]` on
 * the other, no foreign key): their rows live in Prisma's hidden join table, which has no id and no model, so clientdb
 * can't sync them. Omitting either side's list field says to leave the relation out.
 */
function checkImplicitManyToMany(kept: readonly PrismaModel[], omit: Listing) {
  for (const prismaModel of kept) {
    for (const field of prismaModel.fields) {
      const target = kept.find((candidate) => candidate.name === field.type);
      const other = target && manyToManyOtherSide(target, field);
      if (!target || !other) continue;
      if (omit[prismaModel.name]?.includes(field.name) || omit[target.name]?.includes(other.name)) continue;
      // Each relation once: from the side whose name sorts first.
      if (`${target.name}.${other.name}` < `${prismaModel.name}.${field.name}`) continue;
      const [first, second] = [prismaModel.name, target.name].sort() as [string, string];
      throw new Error(
        `fromPrisma: ${prismaModel.name}.${field.name} ↔ ${target.name}.${other.name} is an implicit many-to-many relation; its rows live in Prisma's join table _${field.relationName}, which has no model, so clientdb can't sync it. ` +
          `To sync it, make the join table an explicit model in schema.prisma (a ${first}${second} model with ${lowerFirst(first)}Id and ${lowerFirst(second)}Id, their two relations, and @@id([${lowerFirst(first)}Id, ${lowerFirst(second)}Id])). ` +
          `To leave it out, omit the list fields: omit: { ${prismaModel.name}: ["${field.name}"], ${target.name}: ["${other.name}"] }.`,
      );
    }
  }
}

const listWithoutKey = (field: PrismaField) => field.kind === "object" && field.isList && !field.relationFromFields?.length;

/** The other side of `field` when the two make an implicit many-to-many relation (both lists, no foreign key). */
function manyToManyOtherSide(target: PrismaModel, field: PrismaField): PrismaField | undefined {
  if (!listWithoutKey(field)) return undefined;
  return target.fields.find((candidate) => candidate !== field && candidate.relationName === field.relationName && listWithoutKey(candidate));
}

function isManyToMany(models: readonly PrismaModel[], field: PrismaField): boolean {
  const target = models.find((candidate) => candidate.name === field.type);
  return !!target && !!manyToManyOtherSide(target, field);
}

function lowerFirst(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

/** `Model.relation` on the other side of back relation `field`: the one that holds the foreign key. */
function datamodelFieldHoldingKey(models: readonly PrismaModel[], field: PrismaField): string | null {
  const target = models.find((candidate) => candidate.name === field.type);
  const holder = target?.fields.find((candidate) => candidate.kind === "object" && candidate.relationName === field.relationName && !!candidate.relationFromFields?.length);
  return target && holder ? `${target.name}.${holder.name}` : null;
}
