import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import GithubSlugger from "github-slugger";
import matter from "gray-matter";
import { SITE_URL } from "../components/site";

/** The docs, in reading order. A slug is the path under `/docs`; `""` is the introduction. */
const NAV: readonly { title: string; slugs: readonly string[] }[] = [
  { title: "Get started", slugs: ["", "how-it-works", "quick-start", "thinking-in-clientdb", "installation"] },
  {
    title: "Guides",
    slugs: [
      "client/queries",
      "client/mutations",
      "client/transactions",
      "client/reactivity",
      "server/permissions",
      "guides/permission-recipes",
      "guides/untracked-rows",
      "storage",
      "guides/deploy-vercel-neon",
      "guides/testing",
      "swift",
    ],
  },
  {
    title: "Reference",
    slugs: [
      "schema",
      "schema/prisma",
      "server/engine",
      "transports/http",
      "transports/node",
      "transports/websocket",
      "server/migrations",
      "server/archive-delete",
      "reference/errors",
      "reference/benchmarks",
      "reference/faq",
    ],
  },
  {
    title: "Under the hood",
    slugs: ["concepts", "server/groups", "server/access-changes", "server/conflicts", "server/outbox", "server/postgres", "reference/protocol"],
  },
];

/** Drafts reachable only by URL: not in the sidebar, pager, search, sitemap or llms.txt, and not indexed. */
const UNLISTED: readonly string[] = ["public-api-overview"];
const UNLISTED_SECTION = "Draft";

const CONTENT_DIR = path.join(process.cwd(), "content", "docs");

export interface DocMeta {
  slug: string;
  href: string;
  title: string;
  /** The sidebar label when it should be shorter than the title. */
  navTitle: string;
  description: string;
  section: string;
  unlisted: boolean;
}

export interface Heading {
  depth: 2 | 3;
  text: string;
  id: string;
}

export interface Doc extends DocMeta {
  /** The file under `content/docs`. */
  file: string;
  source: string;
  headings: Heading[];
}

export interface NavSection {
  title: string;
  pages: Pick<DocMeta, "href" | "navTitle">[];
}

export interface SearchEntry {
  /** Page title, or the page and its section heading. */
  title: string;
  section: string;
  href: string;
  text: string;
}

function hrefOf(slug: string) {
  return slug ? `/docs/${slug}` : "/docs";
}

function fileOf(slug: string) {
  const direct = path.join(CONTENT_DIR, `${slug || "index"}.mdx`);
  if (existsSync(direct)) return direct;
  return path.join(CONTENT_DIR, slug, "index.mdx");
}

const cache = new Map<string, Doc>();

/** Inline markdown reduced to the text rehype-slug sees, so heading ids match. */
function plainInline(text: string) {
  return text
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/\*([^*]*)\*/g, "$1")
    .trim();
}

function extractHeadings(source: string): Heading[] {
  const slugger = new GithubSlugger();
  const headings: Heading[] = [];
  let inFence = false;
  for (const line of source.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const match = /^(#{2,3})\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const text = plainInline(match[2]!);
    headings.push({ depth: match[1]!.length as 2 | 3, text, id: slugger.slug(text) });
  }
  return headings;
}

export function getDoc(slug: string): Doc | null {
  const cached = cache.get(slug);
  if (cached) return cached;
  const unlisted = UNLISTED.includes(slug);
  const section = unlisted ? { title: UNLISTED_SECTION } : NAV.find((s) => s.slugs.includes(slug));
  if (!section) return null;
  const file = fileOf(slug);
  const { data, content } = matter(readFileSync(file, "utf8"));
  const doc: Doc = {
    slug,
    href: hrefOf(slug),
    title: String(data.title),
    navTitle: String(data.navTitle ?? data.title),
    description: String(data.description ?? ""),
    section: section.title,
    unlisted,
    file: path.relative(CONTENT_DIR, file),
    source: content,
    headings: extractHeadings(content),
  };
  cache.set(slug, doc);
  return doc;
}

/** Listed pages, in reading order. */
export function allSlugs(): string[] {
  return NAV.flatMap((section) => section.slugs);
}

/** Every page that gets built, unlisted drafts included. */
export function builtSlugs(): string[] {
  return [...allSlugs(), ...UNLISTED];
}

export function getNav(): NavSection[] {
  return NAV.map((section) => ({
    title: section.title,
    pages: section.slugs.map((slug) => {
      const doc = getDoc(slug)!;
      return { href: doc.href, navTitle: doc.navTitle };
    }),
  }));
}

export function getNeighbours(slug: string): { prev: DocMeta | null; next: DocMeta | null } {
  const slugs = allSlugs();
  const index = slugs.indexOf(slug);
  if (index === -1) return { prev: null, next: null };
  const meta = (s: string | undefined) => {
    if (s === undefined) return null;
    const { source: _source, headings: _headings, file: _file, ...rest } = getDoc(s)!;
    return rest;
  };
  return { prev: meta(index > 0 ? slugs[index - 1] : undefined), next: meta(slugs[index + 1]) };
}

/** Markdown reduced to searchable text: no code blocks, JSX tags or markup. */
function plainText(markdown: string) {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<\/?[A-Z][^>]*>/g, " ")
    .replace(/^\s*\|?[-:| ]+\|?\s*$/gm, " ")
    .replace(/[|#>*_]/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** One entry per page and per `##`/`###` section, for the search dialog. */
export function getSearchIndex(): SearchEntry[] {
  const entries: SearchEntry[] = [];
  for (const slug of allSlugs()) {
    const doc = getDoc(slug)!;
    const parts = doc.source.split(/^(?=#{2,3}\s)/m);
    const slugger = new GithubSlugger();
    const preamble = /^#{2,3}\s/.test(parts[0] ?? "") ? "" : (parts[0] ?? "");
    entries.push({ title: doc.title, section: doc.section, href: doc.href, text: plainText(`${doc.description} ${preamble}`).slice(0, 280) });
    for (const part of parts) {
      const match = /^(#{2,3})\s+(.+?)\s*$/m.exec(part);
      if (!match || match.index !== 0) continue;
      const heading = plainInline(match[2]!);
      entries.push({
        title: `${doc.title} › ${heading}`,
        section: doc.section,
        href: `${doc.href}#${slugger.slug(heading)}`,
        text: plainText(part.slice(match[0].length)).slice(0, 280),
      });
    }
  }
  return entries;
}

/** Absolute links in llms.txt; `SITE_URL` overrides the origin, e.g. for preview deploys. */
const SITE_ORIGIN = process.env.SITE_URL ?? SITE_URL;

/** A page as standalone Markdown: title, description, then its MDX source. */
export function pageMarkdown(doc: Doc) {
  return `# ${doc.title}\n\n${doc.description ? `> ${doc.description}\n\n` : ""}${doc.source.trim()}\n`;
}

/** `llms.txt`: what clientdb is, then every docs page with its one-line description. */
export function getLlmsIndex() {
  const sections = getNav().map((section) => {
    const lines = section.pages.map((page) => {
      const doc = allSlugs().map((slug) => getDoc(slug)!).find((d) => d.href === page.href)!;
      return `- [${doc.title}](${SITE_ORIGIN}${doc.href}): ${doc.description}`;
    });
    return `## ${section.title}\n\n${lines.join("\n")}`;
  });
  return `# clientdb\n\n> clientdb: your Postgres, right in the client. Instant, and safe by one set of permission rules. A type-safe, local-first sync engine for Postgres apps. Clients hold a live, offline-capable replica of exactly the rows they may read, derived from typed permission rules. Prisma integration, a Next.js route handler with no sockets, React/MobX and Swift clients.\n\nThe full docs as one file: ${SITE_ORIGIN}/llms-full.txt\n\n${sections.join("\n\n")}\n`;
}

/** `llms-full.txt`: every docs page in reading order, as Markdown. */
export function getLlmsFull() {
  return allSlugs()
    .map((slug) => pageMarkdown(getDoc(slug)!))
    .join("\n---\n\n");
}
