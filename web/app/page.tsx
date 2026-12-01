import { ClosingCta } from "../components/marketing/ClosingCta";
import { Features } from "../components/marketing/Features";
import { Hero } from "../components/marketing/Hero";
import { HowItWorks } from "../components/marketing/HowItWorks";
import { Numbers } from "../components/marketing/Numbers";
import { Platforms } from "../components/marketing/Platforms";
import { Playground } from "../components/marketing/Playground";
import { SNIPPETS, type HighlightedSnippets, type SnippetName } from "../components/marketing/snippets";
import { WritePath } from "../components/marketing/WritePath";
import { SiteFooter } from "../components/SiteFooter";
import { SiteHeader } from "../components/SiteHeader";
import { highlight } from "../lib/highlight";

async function highlightSnippets(): Promise<HighlightedSnippets> {
  const entries = await Promise.all(
    (Object.keys(SNIPPETS) as SnippetName[]).map(async (name) => {
      const { code, lang, title } = SNIPPETS[name];
      return [name, { html: await highlight(code, lang), title, lang }] as const;
    }),
  );
  return Object.fromEntries(entries) as HighlightedSnippets;
}

export default async function Home() {
  const snippets = await highlightSnippets();
  return (
    <>
      <SiteHeader />
      <main id="main">
        <Hero snippets={snippets} />
        <Playground />
        <Features />
        <HowItWorks snippets={snippets} />
        <WritePath />
        <Platforms snippets={snippets} />
        <Numbers />
        <ClosingCta />
      </main>
      <SiteFooter />
    </>
  );
}
