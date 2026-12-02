"use client";

import { SnippetTabs } from "./CodeTabs";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

export function Libraries({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="libraries-title" id="libraries">
      <Container>
        <SectionHeader
          id="libraries-title"
          eyebrow="Your stack"
          title="Plugs into the libraries you already use."
          lead="Every field, relation and query is reactive: when data changes, whatever reads it updates. Use the built-in React hooks, or plug in MobX and keep writing the stores and computed values you know."
        />
        <SnippetTabs
          center
          label="Libraries"
          snippets={snippets}
          tabs={[
            { id: "react", label: "React", files: ["libReact"] },
            { id: "mobx", label: "MobX", files: ["libMobx"] },
            { id: "vue", label: "Vue", badge: "Soon", files: ["libVue"] },
            { id: "svelte", label: "Svelte", badge: "Soon", files: ["libSvelte"] },
            { id: "solid", label: "Solid", badge: "Soon", files: ["libSolid"] },
            { id: "vanilla", label: "No framework", files: ["libVanilla"] },
          ]}
        />
      </Container>
    </Section>
  );
}
