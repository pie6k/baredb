import path from "node:path";
import type { NextConfig } from "next";

const repositoryRoot = path.join(import.meta.dirname, "../../../..");

// What `create-next-app` generates since Next 16 (`cacheComponents: true`), plus the monorepo root.
const nextConfig: NextConfig = {
  cacheComponents: true,
  turbopack: { root: repositoryRoot },
  outputFileTracingRoot: repositoryRoot,
  typescript: { ignoreBuildErrors: true },
};

export default nextConfig;
