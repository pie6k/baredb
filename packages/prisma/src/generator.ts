import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import generatorHelper from "@prisma/generator-helper";
import { emitDatamodel } from "./dmmf";

export const DEFAULT_OUTPUT = "generated/clientdb";

/**
 * `generator clientdb { provider = "clientdb-prisma" }`: writes `index.ts` exporting `prismaModels` (the subset of
 * the datamodel `fromPrisma` needs), next to Prisma Client and in sync with it on every `prisma generate`. The
 * engine installs its own schema and capture triggers (`clientdb setup`), so schema.prisma needs nothing else.
 */
export function startGenerator(): void {
  generatorHelper.generatorHandler({
    onManifest: () => ({ prettyName: "clientdb datamodel", defaultOutput: `./${DEFAULT_OUTPUT}` }),
    async onGenerate(options) {
      const output = options.generator.output?.value;
      if (!output) throw new Error("clientdb generator: no output directory");
      await mkdir(output, { recursive: true });
      await writeFile(join(output, "index.ts"), emitDatamodel(options.dmmf.datamodel as never));
    },
  });
}
