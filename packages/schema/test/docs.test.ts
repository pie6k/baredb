import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../..", import.meta.url));

/** Options the types now refuse, as they would appear in a snippet. */
const REMOVED = [{ pattern: /\bowned:\s*(true|false|\{)/, instead: 'onDelete: "cascade" on the relation' }];

function* files(directory: string): Generator<string> {
  for (const entry of readdirSync(directory)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.(mdx?|tsx?)$/.test(entry)) yield path;
  }
}

it("docs, READMEs and the website show no removed options", () => {
  const sources = [...files(join(root, "web/content")), ...files(join(root, "web/app")), ...files(join(root, "web/components")), join(root, "README.md"), ...readdirSync(join(root, "packages")).map((name) => join(root, "packages", name, "README.md"))];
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
