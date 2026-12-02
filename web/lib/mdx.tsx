import { evaluate } from "@mdx-js/mdx";
import rehypeShiki from "@shikijs/rehype";
import * as runtime from "react/jsx-runtime";
import rehypeSlug from "rehype-slug";
import remarkGfm from "remark-gfm";
import { ApiStatus, Callout, Card, Cards, CodeBlock, DocLink, Heading2, Heading3, Table } from "../components/docs/mdxComponents";
import { Picture, ReplicaPicture } from "../components/docs/Pictures";
import { labelTransformer, SHIKI_THEMES } from "./highlight";

const components = {
  pre: CodeBlock,
  ApiStatus,
  a: DocLink,
  h2: Heading2,
  h3: Heading3,
  table: Table,
  Callout,
  Card,
  Cards,
  Picture,
  ReplicaPicture,
};

/** Compiles a docs page and renders it with the site's components. Runs at build time (static params). */
export async function renderMdx(source: string) {
  const { default: Content } = await evaluate(source, {
    ...runtime,
    remarkPlugins: [remarkGfm],
    rehypePlugins: [rehypeSlug, [rehypeShiki, { themes: SHIKI_THEMES, defaultColor: false, transformers: [labelTransformer] }]],
  });
  return <Content components={components} />;
}
