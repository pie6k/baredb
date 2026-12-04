import { createInterface } from "node:readline";
import type { DmmfDatamodelLike } from "./dmmf";

/** What `prisma generate` sends a generator, in every Prisma version clientdb supports (5 and later). */
export interface GenerateParams {
  readonly generator: { readonly output?: { readonly value?: string | null } | null };
  readonly dmmf: { readonly datamodel: DmmfDatamodelLike };
  /** The schema's source text (all files of a multi-file schema, in Prisma 6 and later). */
  readonly datamodel: string;
  readonly schemaPath?: string;
  readonly datasources?: readonly { readonly provider?: string; readonly activeProvider?: string }[];
}

export interface GeneratorHandler {
  readonly manifest: { readonly prettyName: string; readonly defaultOutput: string };
  generate(params: GenerateParams): Promise<void>;
}

/**
 * Prisma's generator protocol: JSON-RPC requests on stdin, one per line, answered on stderr. It is the same from
 * Prisma 2 to 7, so the generator needs none of Prisma's packages and runs under whichever CLI the app has.
 */
export function serveGenerator(handler: GeneratorHandler): void {
  const respond = (response: object) => process.stderr.write(`${JSON.stringify({ jsonrpc: "2.0", ...response })}\n`);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", async (line) => {
    const request = JSON.parse(line) as { readonly id: number; readonly method: string; readonly params?: unknown };
    if (request.method === "getManifest") return respond({ id: request.id, result: { manifest: handler.manifest } });
    if (request.method !== "generate") return;
    try {
      await handler.generate(request.params as GenerateParams);
      respond({ id: request.id, result: null });
    } catch (error) {
      const failure = error as Error;
      respond({ id: request.id, error: { code: -32000, message: failure.message, data: { stack: failure.stack } } });
    }
  });
  process.stdin.resume();
}
