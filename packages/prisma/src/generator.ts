import { readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { emitDatamodel } from "./dmmf";
import { serveGenerator, type GenerateParams } from "./generatorProtocol";
import { isPrisma5Datamodel, nativeTypes } from "./prisma5";

export const DEFAULT_OUTPUT = "generated/clientdb";

/** The oldest Prisma whose generator input clientdb reads. */
const OLDEST_PRISMA = 5;

/**
 * `generator clientdb { provider = "clientdb-prisma" }`: writes `index.ts` exporting `prismaModels` (the subset of
 * the datamodel `fromPrisma` needs), next to Prisma Client and in sync with it on every `prisma generate`. The
 * engine installs its own schema and capture triggers (`clientdb setup`), so schema.prisma needs nothing else.
 * Runs under Prisma 5 and later.
 */
export function startGenerator(): void {
  serveGenerator({
    manifest: { prettyName: "clientdb datamodel", defaultOutput: `./${DEFAULT_OUTPUT}` },
    async generate(params) {
      const output = params.generator.output?.value;
      if (!output) throw new Error("clientdb generator: no output directory");
      checkPrisma(params);
      await mkdir(output, { recursive: true });
      await writeFile(join(output, "index.ts"), emitDatamodel(params.dmmf.datamodel, { schema: schemaSource(params) }));
    },
  });
}

function checkPrisma(params: GenerateParams) {
  const provider = params.datasources?.[0]?.activeProvider ?? params.datasources?.[0]?.provider;
  if (provider && provider !== "postgresql" && provider !== "postgres") {
    throw new Error(`clientdb generator: clientdb syncs PostgreSQL databases, and this schema's datasource is ${provider}`);
  }
  const version = prismaVersion(params.schemaPath);
  if (version !== null && version < OLDEST_PRISMA) {
    throw new Error(`clientdb generator: clientdb needs Prisma ${OLDEST_PRISMA} or later, and this project has Prisma ${version}`);
  }
}

/** The major version of the `prisma` package the schema's project resolves, or null when it can't tell. */
function prismaVersion(schemaPath: string | undefined): number | null {
  try {
    const from = createRequire(join(schemaPath ? dirname(schemaPath) : process.cwd(), "noop.js"));
    const version = (JSON.parse(readFileSync(from.resolve("prisma/package.json"), "utf8")) as { version: string }).version;
    return Number(version.split(".")[0]);
  } catch {
    return null;
  }
}

/**
 * The schema's source text. Prisma 5 may pass only the main file of a multi-file schema (`prismaSchemaFolder`):
 * when a model is missing from it, every `.prisma` file of the schema's folder is read.
 */
function schemaSource(params: GenerateParams): string {
  if (!isPrisma5Datamodel(params.dmmf.datamodel) || !params.schemaPath) return params.datamodel;
  const declared = nativeTypes(params.datamodel);
  if (params.dmmf.datamodel.models.every((prismaModel) => declared.has(prismaModel.name))) return params.datamodel;
  const folder = statSync(params.schemaPath).isDirectory() ? params.schemaPath : dirname(params.schemaPath);
  return prismaFiles(folder)
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

function prismaFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return entry.name === "migrations" || entry.name === "node_modules" ? [] : prismaFiles(path);
    return entry.name.endsWith(".prisma") ? [path] : [];
  });
}
