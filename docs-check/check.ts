/**
 * Type-checks every TypeScript snippet users see against the packages in this repository: the docs pages
 * (`web/content/docs`), the READMEs and the landing page (`web/components/marketing/snippets.ts`).
 *
 * Each snippet is written into a copy of an example app (`docs-check/apps/<app>`) at the path its title names,
 * so its imports (`@/sync/db`, `../schema`) resolve to the app, and the snippets of one page build on each other.
 * Only errors inside snippets are reported. A page's snippets use the app named in `PAGE_APPS` (default `todo`);
 * a fence can pick another with `app="…"`.
 *
 * Untitled snippets are fragments of the page's app: names they use but don't import or declare (`db`, `todo`)
 * come from `FRAGMENT_CONTEXT`.
 *
 * Run: `yarn docs:check`, or `yarn docs:check quick-start` for the pages whose path contains that text. It generates
 * the apps' Prisma Client and clientdb models first.
 */
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const checkDir = join(root, "docs-check");
const outDir = join(checkDir, ".out");

/** The app each docs page's snippets build on, when it isn't the todo app of the quick start. */
const PAGE_APPS: Record<string, string> = {
  "web/content/docs/public-api-overview.mdx": "framecast",
  "web/content/docs/guides/force-sync.mdx": "framecast",
};

/** Landing snippets that aren't clientdb code: the "before" side, and clients marked "Soon" on the page. */
const LANDING_SKIP = new Set(["normalQuery", "normalMutation", "normalView", "libVue", "libSvelte", "libSolid", "clientReactNative"]);

/** What an untitled fragment may use without importing it, per app: the name and the line that provides it. */
const FRAGMENT_CONTEXT: Record<string, Record<string, string>> = {
  todo: {
    db: 'import { db } from "@/sync/db";',
    Todo: 'import type { Todo } from "@/sync/db";',
    Project: 'import type { Project } from "@/sync/db";',
    schema: 'import { schema } from "@/sync/schema";',
    permissions: 'import { permissions } from "@/sync/permissions";',
    engine: 'import { engine } from "@/sync/engine";',
    prisma: 'import { prisma } from "@/lib/prisma";',
    createEngine: 'import { createEngine } from "@clientdb/server";',
    createDatabaseClient: 'import { createDatabaseClient } from "@clientdb/client";',
    useLive: 'import { useLive } from "@clientdb/react";',
    todo: "declare const todo: Todo;",
    project: "declare const project: Project;",
    todoId: "declare const todoId: string;",
    projectId: "declare const projectId: string;",
    id: "declare const id: string;",
    title: "declare const title: string;",
    syncServer: 'declare const syncServer: ReturnType<typeof import("@clientdb/server").createSyncServer>;',
    server: 'declare const server: import("node:http").Server;',
  },
};
FRAGMENT_CONTEXT.framecast = { db: 'import { dashboardDb as db } from "@/sync/dashboardDb";' };
FRAGMENT_CONTEXT.teams = { schema: 'import { schema } from "@/sync/schema";' };

interface Snippet {
  /** Where it's shown, as `file:line`. */
  source: string;
  page: string;
  app: string;
  lang: "ts" | "tsx";
  /** The path it claims in the app (`src/sync/db.ts`), or undefined for a fragment. */
  path: string | undefined;
  code: string;
}

function* files(directory: string, pattern: RegExp): Generator<string> {
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) yield* files(path, pattern);
    else if (pattern.test(entry)) yield path;
  }
}

function lineOf(text: string, index: number) {
  return text.slice(0, index).split("\n").length;
}

/** A title names a file of the app when it looks like one (`src/sync/db.ts`, `test/rules.test.ts`). */
function appPath(title: string | undefined, lang: "ts" | "tsx") {
  if (!title) return undefined;
  const path = title.split(" ")[0]!;
  if (!/^[\w@[\].\-/]+\.(ts|tsx)$/.test(path)) return undefined;
  return path.endsWith(`.${lang}`) || lang === "ts" ? path : path.replace(/\.ts$/, ".tsx");
}

function markdownSnippets(file: string, defaultApp: string): Snippet[] {
  const text = readFileSync(file, "utf8");
  const page = relative(root, file);
  const snippets: Snippet[] = [];
  const fence = /^([ \t]*)```(tsx|ts)\b([^\n]*)\n([\s\S]*?)^\1```/gm;
  for (const match of text.matchAll(fence)) {
    const [, indent, lang, meta, body] = match as unknown as [string, string, "ts" | "tsx", string, string];
    const code = body.replace(new RegExp(`^${indent}`, "gm"), "");
    let title = /title="([^"]+)"/.exec(meta)?.[1];
    // READMEs name the file in a first-line comment instead
    title ??= /^\/\/ ((?:src|test|scripts|server)\/\S+\.tsx?)\s*$/m.exec(code.split("\n")[0] ?? "")?.[1];
    snippets.push({
      source: `${page}:${lineOf(text, match.index)}`,
      page,
      app: /app="([^"]+)"/.exec(meta)?.[1] ?? defaultApp,
      lang,
      path: appPath(title, lang),
      code,
    });
  }
  return snippets;
}

async function landingSnippets(): Promise<Snippet[]> {
  const file = join(root, "web/components/marketing/snippets.ts");
  const { SNIPPETS } = (await import(file)) as { SNIPPETS: Record<string, { title: string; lang: string; code: string }> };
  const text = readFileSync(file, "utf8");
  return Object.entries(SNIPPETS)
    .filter(([name, snippet]) => (snippet.lang === "ts" || snippet.lang === "tsx") && !LANDING_SKIP.has(name))
    .map(([name, snippet]) => {
      const lang = snippet.lang as "ts" | "tsx";
      return {
        source: `web/components/marketing/snippets.ts:${lineOf(text, text.indexOf(`  ${name}: {`))} (${name})`,
        // each section of the page (schema, permissions, local data, models, …) builds on the example app alone
        page: `landing:${/^[a-z]+/.exec(name)![0]}`,
        app: "todo",
        lang,
        path: appPath(snippet.title, lang),
        code: snippet.code,
      };
    });
}

/** Imports and declarations a fragment needs from the page's app, for the names it uses without defining them. */
function fragmentPrelude(code: string, app: string) {
  const context = FRAGMENT_CONTEXT[app] ?? {};
  const lines: string[] = [];
  for (const [name, line] of Object.entries(context)) {
    if (!new RegExp(`(?<![\\w$.])${name.replace("$", "\\$")}\\b`).test(code)) continue;
    const defined = new RegExp(`(import[^;]*[{,\\s]${name}[\\s,}][^;]*from|(const|let|function|class|interface|type)\\s+${name}\\b|[(,{]\\s*${name}\\s*[:?][^:]|\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=)`).test(code);
    if (!defined) lines.push(line);
  }
  // a fragment's `Todo` type needs its import even when only `todo` is declared
  if (lines.some((line) => line.includes(": Todo")) && !lines.some((line) => line.includes("type { Todo }")) && !/\bTodo\b.*from/.test(code)) {
    const typeLine = context.Todo;
    if (typeLine) lines.unshift(typeLine);
  }
  if (lines.some((line) => line.includes(": Project")) && !lines.some((line) => line.includes("type { Project }")) && !/\bProject\b.*from/.test(code)) {
    const typeLine = context.Project;
    if (typeLine) lines.unshift(typeLine);
  }
  return lines;
}

interface Variant {
  name: string;
  app: string;
  /** Snippet files in this variant, by path relative to the variant, with the snippet and its line offset. */
  files: Map<string, { snippet: Snippet; offset: number }>;
  /** Files an earlier copy of the page checks, written here too so later snippets can import them. */
  inherited: Map<string, Snippet>;
}

/** Groups a page's snippets into copies of its app: a path a page claims twice starts a new copy. */
function variantsOf(snippets: Snippet[]) {
  const variants: Variant[] = [];
  const byPage = new Map<string, Snippet[]>();
  for (const snippet of snippets) byPage.set(`${snippet.page}|${snippet.app}`, [...(byPage.get(`${snippet.page}|${snippet.app}`) ?? []), snippet]);
  for (const [key, pageSnippets] of byPage) {
    const [page, app] = key.split("|") as [string, string];
    const slug = page.replace(/^web\/content\/docs\//, "").replace(/[^\w]+/g, "-");
    let current: Variant | undefined;
    let fragment = 0;
    for (const snippet of pageSnippets) {
      // registering entity classes changes the whole program, so the snippets before it are checked without it
      const registers = /interface Register\b/.test(snippet.code);
      if (!current || registers || (snippet.path && (current.files.has(snippet.path) || current.inherited.has(snippet.path)))) {
        // the new copy keeps the files the page showed so far, checked in the copy that showed them
        const inherited = new Map<string, Snippet>();
        for (const [path, entry] of [...(current?.inherited ?? []), ...[...(current?.files ?? [])].map(([path, { snippet }]) => [path, snippet] as const)]) {
          if (!path.startsWith("src/snippets/")) inherited.set(path, entry);
        }
        current = { name: `${slug}-${app}-${variants.length}`, app, files: new Map(), inherited };
        variants.push(current);
      }
      if (snippet.path) current.inherited.delete(snippet.path);
      if (snippet.path) {
        current.files.set(snippet.path, { snippet, offset: 0 });
      } else {
        fragment += 1;
        current.files.set(`src/snippets/fragment${fragment}.${snippet.lang}`, { snippet, offset: 0 });
      }
    }
    // a file the page shows further down (`./hooks`) is there for the snippets above it too
    const pageVariants = variants.filter((variant) => variant.name.startsWith(`${slug}-${app}-`));
    for (const [index, variant] of pageVariants.entries()) {
      for (const later of pageVariants.slice(index + 1)) {
        for (const [path, { snippet }] of later.files) {
          const known = variant.files.has(path) || variant.inherited.has(path);
          if (!path.startsWith("src/snippets/") && !known && !/interface Register\b/.test(snippet.code)) variant.inherited.set(path, snippet);
        }
      }
    }
  }
  return variants;
}

function writeVariant(variant: Variant) {
  const directory = join(outDir, variant.name);
  const app = join(checkDir, "apps", variant.app);
  if (!existsSync(app)) throw new Error(`${[...variant.files.values()][0]?.snippet.source}: no example app "${variant.app}" in docs-check/apps`);
  cpSync(app, directory, { recursive: true, filter: (path) => !/(\.prisma|prisma\.config\.ts|[/\\]generated)$/.test(path) });
  if (existsSync(join(app, "src/generated"))) symlinkSync(join(app, "src/generated"), join(directory, "src/generated"), "dir");
  for (const [path, snippet] of variant.inherited) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), snippet.code);
  }
  for (const [path, entry] of variant.files) {
    const { snippet } = entry;
    const prelude = snippet.path ? [] : fragmentPrelude(snippet.code, variant.app);
    entry.offset = prelude.length;
    const isModule = /^\s*(import|export)\s/m.test(snippet.code) || prelude.length > 0 || /\bawait\b/.test(snippet.code);
    const code = `${prelude.join("\n")}${prelude.length ? "\n" : ""}${snippet.code}${isModule ? "\nexport {};\n" : ""}`;
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), code);
  }
  const paths: Record<string, string[]> = { "@/*": ["./src/*"] };
  for (const [name, entry] of Object.entries(PACKAGE_ENTRIES)) paths[name] = [relative(directory, join(root, entry))];
  writeFileSync(
    join(directory, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2023",
          lib: ["ES2023", "DOM", "DOM.Iterable"],
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noUncheckedIndexedAccess: true,
          isolatedModules: true,
          verbatimModuleSyntax: true,
          skipLibCheck: true,
          noEmit: true,
          jsx: "react-jsx",
          types: ["node"],
          typeRoots: [relative(directory, join(root, "node_modules/@types"))],
          paths,
        },
        include: ["**/*.ts", "**/*.tsx"],
        exclude: ["src/generated"],
      },
      null,
      2,
    ),
  );
  return directory;
}

/** Every entry point of the packages, from their `exports` (the source files, as inside this repository). */
const PACKAGE_ENTRIES: Record<string, string> = Object.fromEntries(
  readdirSync(join(root, "packages")).flatMap((directory) => {
    const manifest = JSON.parse(readFileSync(join(root, "packages", directory, "package.json"), "utf8")) as { name: string; private?: boolean; exports?: Record<string, unknown> };
    return Object.entries(manifest.exports ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .map(([subpath, file]) => [`${manifest.name}${subpath.slice(1)}`, join("packages", directory, file)]);
  }),
);

async function typecheck(directory: string) {
  const tsc = join(root, "node_modules/.bin/tsc");
  try {
    await run(tsc, ["-p", join(directory, "tsconfig.json")], { cwd: directory, maxBuffer: 64 * 1024 * 1024 });
    return "";
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    return `${stdout ?? ""}${stderr ?? ""}`;
  }
}

/** Writes each app's Prisma Client and clientdb models with the generator in this repository. */
async function generateApps() {
  const prisma = join(root, "node_modules/.bin/prisma");
  await Promise.all(
    readdirSync(join(checkDir, "apps"))
      .filter((app) => existsSync(join(checkDir, "apps", app, "prisma.config.ts")))
      .map((app) => run(prisma, ["generate", "--config", "prisma.config.ts"], { cwd: join(checkDir, "apps", app) })),
  );
}

async function main() {
  const filter = process.argv[2];
  await generateApps();
  const docs = [...files(join(root, "web/content/docs"), /\.mdx$/)];
  const readmes = [join(root, "README.md"), ...readdirSync(join(root, "packages")).map((name) => join(root, "packages", name, "README.md")).filter(existsSync)];
  const snippets = [
    ...[...docs, ...readmes].flatMap((file) => markdownSnippets(file, PAGE_APPS[relative(root, file)] ?? "todo")),
    ...(await landingSnippets()),
  ].filter((snippet) => !filter || snippet.page.includes(filter));

  rmSync(outDir, { recursive: true, force: true });
  const variants = variantsOf(snippets);
  const queue = variants.map((variant) => ({ variant, directory: writeVariant(variant) }));
  const failures: string[] = [];
  const workers = Array.from({ length: Math.max(1, Math.min(availableParallelism(), 8)) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const output = await typecheck(job.directory);
      for (const line of output.split("\n")) {
        const match = /^(.+?)\((\d+),(\d+)\): (error TS\d+: .*)$/.exec(line.trim());
        if (!match) continue;
        const [, file, row, column, message] = match as unknown as [string, string, string, string, string];
        const path = relative(job.directory, join(job.directory, file)).replaceAll("\\", "/");
        const entry = job.variant.files.get(path);
        if (!entry) continue;
        const [source, startLine] = entry.snippet.source.split(":") as [string, string];
        const shown = Number(row) - entry.offset;
        const at = entry.snippet.page.startsWith("landing:") ? entry.snippet.source : `${source}:${Number(startLine) + shown}`;
        failures.push(`${at}:${column} ${message}\n    ${entry.snippet.code.split("\n")[shown - 1]?.trim() ?? ""}`);
      }
    }
  });
  await Promise.all(workers);
  console.log(`${snippets.length} snippets in ${variants.length} app copies`);
  if (failures.length) {
    console.error(`\n${failures.length} type errors in snippets:\n\n${failures.join("\n")}`);
    process.exit(1);
  }
  console.log("Every snippet type-checks.");
}

await main();
