"use client";

import { CodeFiles } from "./CodeTabs";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

export function Models({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="models-title" id="models">
      <Container>
        <SectionHeader
          id="models-title"
          eyebrow="Your logic"
          title="Extend models with your own methods."
          lead="Models are plain classes. Add the methods and getters your app needs; getters stay reactive like any field, and relations return your classes everywhere."
        />
        <CodeFiles snippets={snippets} files={["modelsClasses", "modelsClient", "modelsLive", "modelsUseLive"]} />
      </Container>
    </Section>
  );
}
