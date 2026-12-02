import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocArticle } from "../../../components/docs/DocArticle";
import { builtSlugs, getDoc, getNeighbours, pageMarkdown } from "../../../lib/docs";
import { renderMdx } from "../../../lib/mdx";

interface PageProps {
  params: Promise<{ slug?: string[] }>;
}

export const dynamicParams = false;

export function generateStaticParams() {
  return builtSlugs().map((slug) => ({ slug: slug ? slug.split("/") : [] }));
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const doc = getDoc((await params).slug?.join("/") ?? "");
  if (!doc) return {};
  return {
    title: doc.slug ? doc.title : "Documentation",
    description: doc.description,
    ...(doc.unlisted ? { robots: { index: false, follow: false } } : {}),
  };
}

export default async function DocPage({ params }: PageProps) {
  const slug = (await params).slug?.join("/") ?? "";
  const doc = getDoc(slug);
  if (!doc) notFound();
  const { prev, next } = getNeighbours(slug);
  const content = await renderMdx(doc.source);
  return (
    <DocArticle
      title={doc.title}
      description={doc.description}
      section={doc.section}
      headings={doc.headings}
      editPath={doc.file}
      markdown={pageMarkdown(doc)}
      prev={prev}
      next={next}
    >
      {content}
    </DocArticle>
  );
}
