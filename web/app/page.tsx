import { AlsoIncluded } from "../components/marketing/AlsoIncluded";
import { BeforeAfter } from "../components/marketing/BeforeAfter";
import { ClosingCta } from "../components/marketing/ClosingCta";
import { Hero } from "../components/marketing/Hero";
import { NoLockIn } from "../components/marketing/NoLockIn";
import { Playground } from "../components/marketing/Playground";
import { Setup } from "../components/marketing/Setup";
import { SNIPPETS, type HighlightedSnippets, type SnippetName } from "../components/marketing/snippets";
import { Speed } from "../components/marketing/Speed";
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
        <Hero />
        <BeforeAfter snippets={snippets} />
        <Playground />
        <Setup snippets={snippets} />
        <Speed />
        <NoLockIn />
        <AlsoIncluded snippets={snippets} />
        <ClosingCta />
      </main>
      <SiteFooter />
    </>
  );
}
