import path from "node:path";
import type { NextConfig } from "next";

const repositoryRoot = path.join(import.meta.dirname, "..");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  agentRules: false,
  turbopack: { root: repositoryRoot },
  outputFileTracingRoot: repositoryRoot,
  // Docs pages read their MDX from disk at build time.
  outputFileTracingIncludes: { "/docs/[[...slug]]": ["./content/docs/**/*"] },
  transpilePackages: ["@baredb/schema", "@baredb/core", "@baredb/client", "@baredb/react"],
  compiler: {
    styledComponents: true,
  },
  // `yarn web typecheck` runs the repo's TypeScript (tsgo); the build doesn't repeat it.
  typescript: { ignoreBuildErrors: true },
};

export default nextConfig;
