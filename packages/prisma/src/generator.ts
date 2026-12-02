import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import generatorHelper from "@prisma/generator-helper";
import { datamodelSubset, emitDatamodel } from "./dmmf";
import { prismaTriggersSql } from "./mapping";
import { missingEngineModels } from "./models";
import { DEFAULT_OUTPUT } from "./triggersCli";

/**
 * `generator clientdb { provider = "clientdb-prisma" }`: writes `index.ts` exporting `prismaModels` (the subset
 * of the datamodel `fromPrisma` needs) and `triggers.sql` (see `npx clientdb-prisma triggers`), next to Prisma
 * Client and in sync with it on every `prisma generate`.
 */
export function startGenerator(): void {
  generatorHelper.generatorHandler({
    onManifest: () => ({ prettyName: "clientdb datamodel", defaultOutput: `./${DEFAULT_OUTPUT}` }),
    async onGenerate(options) {
      const missing = missingEngineModels(options.dmmf.datamodel.models.map((prismaModel) => prismaModel.dbName ?? prismaModel.name));
      if (missing.length) {
        throw new Error(`schema.prisma lacks the clientdb engine tables (${missing.join(", ")}). Add the models printed by \`npx clientdb-prisma models\` and run \`prisma migrate dev\`.`);
      }
      const output = options.generator.output?.value;
      if (!output) throw new Error("clientdb generator: no output directory");
      await mkdir(output, { recursive: true });
      await writeFile(join(output, "index.ts"), emitDatamodel(options.dmmf.datamodel as never));
      await writeFile(join(output, "triggers.sql"), prismaTriggersSql(datamodelSubset(options.dmmf.datamodel as never)));
    },
  });
}
