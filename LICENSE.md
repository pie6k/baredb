# Licenses

clientdb uses two licenses: the code that runs in your app's clients is Apache-2.0, and the server engine is
FSL-1.1-ALv2 (the Functional Source License, which becomes Apache-2.0 two years after each release).

| Part | License |
|---|---|
| `@clientdb/client`, `@clientdb/react`, `@clientdb/mobx`, `@clientdb/schema`, `@clientdb/core` | [Apache-2.0](packages/client/LICENSE) |
| The Swift package (`swift/`) | [Apache-2.0](swift/LICENSE) |
| `@clientdb/server`, including the `clientdb` command | [FSL-1.1-ALv2](packages/server/LICENSE) |
| `@clientdb/prisma`, including the `clientdb-prisma` command and generator | [FSL-1.1-ALv2](packages/prisma/LICENSE) |
| Everything else in this repository (the website, the spec, benchmarks, test fixtures) | Apache-2.0 |

Each package carries its own `LICENSE` file, which ships in its npm tarball, and the `license` field of its
`package.json` names it.

## What FSL-1.1-ALv2 allows

You may use, copy, modify and redistribute the server packages for any purpose except a Competing Use: offering
them, or something substantially similar, to others as a commercial product or service. Running the engine as the
backend of your own app, commercial or not, is a permitted use. Two years after a version is released, that
version is also available under Apache-2.0.

Copyright 2026 Adam Pietrasiak.
