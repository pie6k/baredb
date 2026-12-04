# clientdb spec

The language-neutral contract between the server and every client implementation (TypeScript in `packages/core`, Swift in `swift/`).

| File | What |
|---|---|
| `replica.md` | Replica semantics: rows, overlay replay, `expand` (cascades, setNull, restrict), drafts, undo, server input, change sets |
| `protocol.md`, `protocol.schema.json` | Wire protocol v4: headers, errors and close codes, endpoints, NDJSON messages, encodings |
| `schema-ir.schema.json`, `schemas/*.json` | The schema IR (`clientdb.schema.json`) and the IR of the test schemas |
| `hashes.json` | Schema manifests and their ids, interest sets and their hashes, rows with their canonical encodings and revalidation digests: what every implementation must compute for them |
| `vector.schema.json`, `vectors/*.json` | Conformance vectors: steps plus the exact observation after each |
| `tools/generate.ts` | Regenerates `schemas/`, `vectors/` and `hashes.json` from the reference core (`yarn spec:generate`) |

## Conformance

- An implementation conforms when it reproduces every vector's observations (`replica.md` §8). The TypeScript runner is `checkVector` in `@clientdb/core`; Swift runs the same files.
- The server is held to the same `expand` rules by `packages/server/test/conformance.test.ts`: it replays the local commits of the vectors as system transactions against Postgres and compares the resulting rows.
- CI regenerates the vectors and fails if they differ from the committed files. A semantic change therefore shows up as a vector diff in review.

Export your app's schema for other clients with `exportSchema(schema)` from `@clientdb/schema`, e.g. `writeFileSync("clientdb.schema.json", JSON.stringify(exportSchema(schema)))`.
