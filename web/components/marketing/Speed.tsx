"use client";

import Link from "next/link";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { HundredKDemo } from "../demos/HundredKDemo";
import { Container, Section, SectionHeader } from "./primitives";

/** From bench/RESULTS.md: one machine, local Postgres 16, Node 22. */
const NUMBERS = [
  { value: "~1 ms", label: "for the server to check and save a change" },
  { value: "~2 ms", label: "until a teammate's open app shows it" },
  { value: "0.15 s", label: "to load 25,000 rows on a fresh device" },
  { value: "177 bytes", label: "of memory per row in the browser" },
];

export function Speed() {
  return (
    <Section aria-labelledby="speed-title" id="speed">
      <Container>
        <SectionHeader
          id="speed-title"
          eyebrow="Fast"
          title="Like having all your data in memory. Because it is."
          lead="Lists, filters and counts are answered by the browser, not the network, and stay fast with 100,000 items. Inspired by how Linear feels."
        />
        <HundredKDemo />
        <Numbers>
          {NUMBERS.map((n) => (
            <Tile key={n.label}>
              <Value>{n.value}</Value>
              <Label>{n.label}</Label>
            </Tile>
          ))}
        </Numbers>
        <Footnote>
          Server numbers are measured on one machine with local Postgres, so they exclude network time.{" "}
          <Link href="/docs/reference/benchmarks">Full benchmarks</Link>
        </Footnote>
      </Container>
    </Section>
  );
}

const Numbers = styled.div`
  ${theme.grid.columns(2).gap("related")}
  margin-top: ${theme.gap.block};
  ${theme.media.lg} {
    ${theme.grid.columns(4)}
  }
`;

const Tile = styled.div`
  ${theme.flex.column.gap("tight")}
  ${theme.surface.panel.padding}
  ${theme.color.canvas.asBg}
`;

const Value = styled.span`
  ${theme.type.display.tabular}
  font-size: clamp(1.5rem, 3.5vw, 2rem);
`;

const Label = styled.span`
  ${theme.type.body.secondary}
`;

const Footnote = styled.p`
  margin-top: ${theme.gap.related};
  ${theme.type.caption.secondary.center}
  a {
    ${theme.color.brand.asColor}
    ${theme.state.underlineOnHover}
  }
`;
