import type { DmmfDatamodelLike } from "./dmmf";

/**
 * Prisma 5's DMMF, brought to the shape the rest of this package reads (Prisma 6 and 7's):
 * - fields carry no `nativeType`, so `@db.*` attributes are read from the schema's source text;
 * - a default with arguments is named with them (`uuid(4)`), where later versions say `{ name: "uuid", args: [4] }`.
 */

/** Prisma 6 and later give every field a `nativeType` key (null without `@db.*`); Prisma 5 gives none. */
export function isPrisma5Datamodel(dmmf: DmmfDatamodelLike): boolean {
  const fields = dmmf.models.flatMap((prismaModel) => prismaModel.fields);
  return fields.length > 0 && !fields.some((field) => "nativeType" in field);
}

export function fromPrisma5Datamodel(dmmf: DmmfDatamodelLike, schema: string | undefined): DmmfDatamodelLike {
  if (schema === undefined) {
    throw new Error(
      "clientdb: this is Prisma 5's DMMF, which has no @db.* native types. Use the generator (`generator clientdb { provider = \"clientdb-prisma\" }`), " +
        "or pass the schema's source: datamodelSubset(dmmf, { schema: readFileSync(\"prisma/schema.prisma\", \"utf8\") })",
    );
  }
  const native = nativeTypes(schema);
  return {
    ...dmmf,
    models: dmmf.models.map((prismaModel) => {
      const declared = native.get(prismaModel.name);
      if (!declared) {
        throw new Error(
          `clientdb: model ${prismaModel.name} isn't in the schema source Prisma 5 passed (a multi-file schema?). Keep the schema in one file, or pass every file's source joined`,
        );
      }
      return {
        ...prismaModel,
        fields: prismaModel.fields.map((field) => ({
          ...field,
          nativeType: field.kind === "scalar" ? (declared.get(field.name as string) ?? null) : null,
          ...(field.default !== undefined ? { default: modernDefault(field.default) } : {}),
        })),
      };
    }),
  };
}

/** Arguments Prisma 6 and later fill in when a default function is called without them. */
const IMPLICIT_ARGS: Readonly<Record<string, readonly unknown[]>> = { uuid: [4], cuid: [1] };

/** `{ name: "uuid(4)", args: [] }` → `{ name: "uuid", args: [4] }`, `cuid()` → `cuid` with `[1]`; others unchanged. */
function modernDefault(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("name" in value)) return value;
  const named = value as { readonly name: string; readonly args?: readonly unknown[] };
  const call = /^(\w+)\((.*)\)$/.exec(named.name);
  const name = call ? call[1]! : named.name;
  // Prisma 5 names some calls with their arguments and lists them too (`nanoid(12)`, args [12]): the list wins.
  let args = named.args?.length ? named.args : call && call[2]!.trim() !== "" ? call[2]!.split(",").map((arg) => literal(arg.trim())) : [];
  if (!args.length && IMPLICIT_ARGS[name]) args = IMPLICIT_ARGS[name];
  return { ...named, name, args: [...args] };
}

function literal(text: string): unknown {
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (/^".*"$/.test(text)) return JSON.parse(text);
  return text;
}

/**
 * The `@db.*` attribute of every field, by model (and view) and field name, as `[type, args]` like Prisma 7's
 * `nativeType`. Comments and string contents are blanked first, so neither can look like an attribute or a brace.
 */
export function nativeTypes(schema: string): Map<string, Map<string, readonly [string, readonly string[]]>> {
  const out = new Map<string, Map<string, readonly [string, readonly string[]]>>();
  let current: Map<string, readonly [string, readonly string[]]> | null = null;
  for (const line of blankCommentsAndStrings(schema).split("\n")) {
    const opening = /^\s*(model|view)\s+(\w+)\s*\{/.exec(line);
    if (opening) {
      current = new Map();
      out.set(opening[2]!, current);
      continue;
    }
    if (!current) continue;
    if (/^\s*\}/.test(line)) {
      current = null;
      continue;
    }
    const field = /^\s*(\w+)\s+[\w.]+(\[\])?\??\s*(.*)$/.exec(line);
    if (!field || line.trim().startsWith("@@")) continue;
    const attribute = /@db\.(\w+)(?:\(([^)]*)\))?/.exec(field[3]!);
    if (!attribute) continue;
    const args = attribute[2] === undefined || attribute[2].trim() === "" ? [] : attribute[2].split(",").map((arg) => arg.trim());
    current.set(field[1]!, [attribute[1]!, args]);
  }
  return out;
}

/** Comments become spaces and string contents are emptied, keeping the line structure. */
function blankCommentsAndStrings(schema: string): string {
  let out = "";
  let inString = false;
  for (let index = 0; index < schema.length; index++) {
    const char = schema[index]!;
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') {
        inString = false;
        out += char;
      } else if (char === "\n") {
        inString = false;
        out += char;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && schema[index + 1] === "/") {
      while (index < schema.length && schema[index] !== "\n") index++;
      out += "\n";
    } else out += char;
  }
  return out;
}
