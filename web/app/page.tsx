import type { Metadata } from "next";
import { Clients } from "../components/marketing/Clients";
import { ClosingCta } from "../components/marketing/ClosingCta";
import { Faq } from "../components/marketing/Faq";
import { Hero } from "../components/marketing/Hero";
import { HowItWorks } from "../components/marketing/HowItWorks";
import { Libraries } from "../components/marketing/Libraries";
import { LocalData } from "../components/marketing/LocalData";
import { Models } from "../components/marketing/Models";
import { NoLockIn } from "../components/marketing/NoLockIn";
import { Offline } from "../components/marketing/Offline";
import { Playground } from "../components/marketing/Playground";
import { Realtime } from "../components/marketing/Realtime";
import { RemoveEndpoints } from "../components/marketing/RemoveEndpoints";
import { SNIPPETS, type HighlightedSnippets, type SnippetName } from "../components/marketing/snippets";
import { Speed } from "../components/marketing/Speed";
import { SiteFooter } from "../components/SiteFooter";
import { SiteHeader } from "../components/SiteHeader";
import { highlight } from "../lib/highlight";

export const metadata: Metadata = { alternates: { canonical: "/" } };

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
        <HowItWorks snippets={snippets} />
        <Playground />
        <RemoveEndpoints snippets={snippets} />
        <LocalData snippets={snippets} />
        <Models snippets={snippets} />
        <Libraries snippets={snippets} />
        <NoLockIn />
        <Realtime snippets={snippets} />
        <Speed />
        <Clients snippets={snippets} />
        <Offline />
        <Faq />
        <ClosingCta />
      </main>
      <SiteFooter />
    </>
  );
}
