#!/usr/bin/env node
// Development entry of `clientdb-prisma` inside this repository (the published package runs dist/cli.js).
import { register } from "tsx/esm/api";

register();
await import("../src/cli.ts");
