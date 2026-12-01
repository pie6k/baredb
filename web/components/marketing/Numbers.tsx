"use client";

import Link from "next/link";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { Container, Section, SectionHeader } from "./primitives";

/** From bench/RESULTS.md: one machine, local Postgres 16, Node 22. */
const NUMBERS = [
  { value: "1.17 ms", label: "Mutation p50", detail: "permission checks, routing and outbox" },
  { value: "1.95 ms", label: "Commit → another client", detail: "p50 over WebSocket" },
  { value: "151 ms", label: "25,000-row bootstrap", detail: "streamed NDJSON, in process" },
  { value: "31.5 ms", label: "Promote → 5,000 rows usable", detail: "move-in on the member's client" },
  { value: "2,855 tx/s", label: "Throughput", detail: "16 concurrent writers" },
  { value: "177 B", label: "Client heap per row", detail: "vs 8.5 KB in the old MobX core" },
];

export function Numbers() {
  return (
    <Section aria-labelledby="numbers-title" id="numbers">
      <Container>
        <SectionHeader
          id="numbers-title"
          eyebrow="Benchmarks"
          title="Fast where your users feel it."
          lead={
            <>
              Single node, local Postgres, no network latency. Full methodology in <BenchLink href="/docs/reference/benchmarks">the benchmarks</BenchLink>.
            </>
          }
        />
        <Grid>
          {NUMBERS.map((number) => (
            <Tile key={number.label}>
              <Value>{number.value}</Value>
              <Label>{number.label}</Label>
              <Detail>{number.detail}</Detail>
            </Tile>
          ))}
        </Grid>
      </Container>
    </Section>
  );
}

const BenchLink = styled(Link)`
  ${theme.color.brand.asColor}
  ${theme.state.underlineOnHover}
`;

const Grid = styled.div`
  ${theme.grid.columns(2).gap("related")}

  ${theme.media.lg} {
    ${theme.grid.columns(3)}
  }
`;

const Tile = styled.div`
  ${theme.flex.column.gap("tight")}
  ${theme.surface.panel.padding}
  ${theme.color.canvas.asBg}
`;

const Value = styled.span`
  ${theme.type.display.tabular}
  font-size: clamp(1.625rem, 4vw, 2.25rem);
`;

const Label = styled.span`
  ${theme.type.body.medium}
`;

const Detail = styled.span`
  ${theme.type.caption.secondary}
`;
