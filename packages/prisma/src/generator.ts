import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import generatorHelper from "@prisma/generator-helper";
import { datamodelSubset, emitDatamodel } from "./dmmf";
import { prismaTriggersSql } from "./mapping";
import { missingEngineModels } from "./models";

/**
 * `generator baredb { provider = "baredb-prisma" }`: writes `index.ts` exporting `prismaModels` (the subset
 * of the datamodel `fromPrisma` needs) and `triggers.sql` (see `npx baredb-prisma triggers`), next to Prisma
 * Client and in sync with it on every `prisma generate`.
 */
generatorHelper.generatorHandler({
  onManifest: () => ({ prettyName: "baredb datamodel", defaultOutput: "./generated/baredb" }),
  async onGenerate(options) {
    const missing = missingEngineModels(options.dmmf.datamodel.models.map((m) => m.dbName ?? m.name));
    if (missing.length) {
      throw new Error(`schema.prisma lacks the baredb engine tables (${missing.join(", ")}). Add the models printed by \`npx baredb-prisma models\` and run \`prisma migrate dev\`.`);
    }
    const output = options.generator.output?.value;
    if (!output) throw new Error("baredb generator: no output directory");
    await mkdir(output, { recursive: true });
    await writeFile(join(output, "index.ts"), emitDatamodel(options.dmmf.datamodel as never));
    await writeFile(join(output, "triggers.sql"), prismaTriggersSql(datamodelSubset(options.dmmf.datamodel as never)));
  },
});
