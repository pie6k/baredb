import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import generatorHelper from "@prisma/generator-helper";
import { emitDatamodel } from "./dmmf";
import { missingEngineModels } from "./models";

/**
 * `generator baredb { provider = "baredb-prisma" }`: writes `index.ts` exporting the datamodel subset
 * `fromPrisma` needs, next to Prisma Client and in sync with it on every `prisma generate`.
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
  },
});
