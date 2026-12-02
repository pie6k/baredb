"use client";

import { SnippetTabs } from "./CodeTabs";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

export function Clients({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="clients-title" id="clients">
      <Container>
        <SectionHeader
          id="clients-title"
          eyebrow="Every platform"
          title="Multi-platform: web, iPhone, Mac and more."
          lead="Build your web app and your native apps on the same data. Each one keeps its own copy on the device, so all of them are instant and work offline, and a change in one shows up in the others."
        />
        <SnippetTabs
          center
          label="Platforms"
          snippets={snippets}
          tabs={[
            { id: "web", label: "Web", files: ["clientWeb"] },
            { id: "swift", label: "iPhone and Mac", files: ["clientSwift"] },
            { id: "kotlin", label: "Android", badge: "Soon", files: ["clientKotlin"] },
            { id: "react-native", label: "React Native", badge: "Soon", files: ["clientReactNative"] },
            { id: "flutter", label: "Flutter", badge: "Soon", files: ["clientFlutter"] },
          ]}
        />
      </Container>
    </Section>
  );
}
