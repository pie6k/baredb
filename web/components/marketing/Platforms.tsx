"use client";

import styled from "styled-components";
import { theme } from "../../ui/theme";
import { CodeFrame } from "../CodeFrame";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

export function Platforms({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="platforms-title" id="platforms">
      <Container>
        <SectionHeader
          id="platforms-title"
          eyebrow="Web and native"
          title="One spec. Two idiomatic clients."
          lead="The client is a pure state machine defined in a language-neutral spec. The TypeScript and Swift clients pass the same conformance vectors, so a hidden issue disappears the same way on both."
        />
        <Grid>
          <Column>
            <Label>React · signals or MobX</Label>
            <CodeFrame html={snippets.react.html} title={snippets.react.title} />
          </Column>
          <Column>
            <Label>SwiftUI · @Observable + SQLite</Label>
            <CodeFrame html={snippets.swift.html} title={snippets.swift.title} />
          </Column>
        </Grid>
      </Container>
    </Section>
  );
}

const Grid = styled.div`
  ${theme.grid.gap("block")}

  ${theme.media.lg} {
    ${theme.grid.columns(2)}
  }
`;

const Column = styled.div`
  ${theme.flex.column.gap("related")}
  min-width: 0;
`;

const Label = styled.p`
  ${theme.type.body.medium.secondary}
`;
