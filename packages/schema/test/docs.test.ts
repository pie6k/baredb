import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../..", import.meta.url));

/** Options the types now refuse, as they would appear in a snippet. */
const REMOVED = [
  { pattern: /\bowned:\s*(true|false|\{)/, instead: 'onDelete: "cascade" on the relation' },
  { pattern: /clientdb-prisma (models|triggers)/, instead: "nothing: the engine sets up schema clientdb and the capture triggers (clientdb setup --print-sql for a migration)" },
  { pattern: /engine\.(changed|reconcile|resync|uncaptured)\(/, instead: "nothing: the capture triggers see every write" },
  { pattern: /\bclientdb_(row|outbox|log|head|viewer_groups|group_touch|changes|transactions)\b/, instead: "the tables of schema clientdb (clientdb.changes, clientdb.log, …)" },
  { pattern: /\bwarnUntracked\b|untracked-rows|knownGroups|\$groups\b|fieldGroups/, instead: "the v3 equivalents (tokens, hidden fields)" },
  { pattern: /\$staff\b|\$\.claims\.|\bclaim\.(boolean|string|strings|idOf|idsOf)\(|\$session\.claims\b|\bhasClaim\b|\bisGranted\(|\bvalues?\(of:/, instead: "declareClaim(name) (.uuid(), .string()), $.claim(claim) in rules and db.$session.claim(claim)" },
  { pattern: /\$session\.viewerId\b/, instead: "db.$viewerId" },
  { pattern: /\bcompileAccess\b|\.explain\(\)/, instead: "compilePlan(schema, permissions)" },
  { pattern: /\binclude:\s*\[/, instead: "fromPrisma's sync, exclude and syncAuthModels" },
  { pattern: /\bmutators?\b|\$call\(/, instead: "your own server actions, called through db.$action" },
];

function* files(directory: string): Generator<string> {
  for (const entry of readdirSync(directory)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.(mdx?|tsx?)$/.test(entry)) yield path;
  }
}

it("docs, READMEs and the website show no removed options or APIs", () => {
  const sources = [...files(join(root, "web/content")), ...files(join(root, "web/app")), ...files(join(root, "web/components")), join(root, "README.md"), join(root, "swift/README.md"), ...readdirSync(join(root, "packages")).map((name) => join(root, "packages", name, "README.md"))];
  const found: string[] = [];
  for (const path of sources) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    text.split("\n").forEach((line, index) => {
      for (const removed of REMOVED) if (removed.pattern.test(line)) found.push(`${path.slice(root.length)}:${index + 1} (use ${removed.instead})`);
    });
  }
  expect(found).toEqual([]);
});
