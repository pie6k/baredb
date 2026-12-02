# @clientdb/core

The platform-neutral core of [clientdb](https://clientdblib.vercel.app): the protocol types and the replica that keeps a device's copy of the data, its pending changes and its undo history. [`@clientdb/client`](../client) builds on it, and the [Swift client](../../swift) implements the same rules.

Apps don't use this package directly; use [`@clientdb/client`](../client) instead. It's for people building a new client or checking one against the spec.

## Install

The packages aren't on npm yet. Add the clientdb repository to your monorepo and depend on the package from source ([installation](https://clientdblib.vercel.app/docs/installation)):

```json
{
  "dependencies": {
    "@clientdb/core": "workspace:*"
  }
}
```

## Example

Check an implementation against the conformance vectors in [`spec/vectors`](../../spec/vectors):

```ts
// test/conformance.test.ts
import { readFileSync } from "node:fs";
import { checkVector, type Vector } from "@clientdb/core";
import { schemaFromIR, type SchemaIR } from "@clientdb/schema";

const vector = JSON.parse(readFileSync("spec/vectors/delete-cascade.json", "utf8")) as Vector;
const schemaIR = JSON.parse(readFileSync(`spec/schemas/${vector.schema}`, "utf8")) as SchemaIR;

const mismatch = checkVector(schemaFromIR(schemaIR), vector);
// null when every step matches, otherwise the first step whose observation differs
```

The semantics are written down in [`spec/replica.md`](../../spec/replica.md) and [`spec/protocol.md`](../../spec/protocol.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
