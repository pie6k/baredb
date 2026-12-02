"use client";

import { DatabaseIcon, DoorOpenIcon, InfoIcon, LayersIcon, ServerOffIcon } from "lucide-react";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { Container, Section, SectionHeader } from "./primitives";

const POINTS = [
  {
    icon: DatabaseIcon,
    title: "Your tables, your schema",
    text: "Data stays in your Postgres tables, shaped by your Prisma schema. clientdb doesn't copy it anywhere else and never changes your tables.",
  },
  {
    icon: ServerOffIcon,
    title: "No extra service",
    text: "It runs inside your Next.js app. No hosted backend to sign up for, no separate sync server, no database extensions.",
  },
  {
    icon: LayersIcon,
    title: "Any Postgres",
    text: "Neon, Supabase, RDS, or Postgres on your laptop. It works on serverless hosts like Vercel without a background process.",
  },
  {
    icon: DoorOpenIcon,
    title: "Easy to leave",
    text: "Remove the route, the triggers and the small bookkeeping tables clientdb adds, and your app's data is exactly where it always was.",
  },
];

export function NoLockIn() {
  return (
    <Section aria-labelledby="lockin-title" id="no-lock-in">
      <Container>
        <SectionHeader
          id="lockin-title"
          eyebrow="You own your data"
          title="No vendor lock-in: it's just your Postgres."
          lead="clientdb is a library, not a platform. All your data lives in normal tables in your own Postgres database, and you keep your hosting."
        />
        <Diagram aria-hidden>
          <Box data-kind="device">Browser / iPhone</Box>
          <Arrow>⇄</Arrow>
          <Box data-kind="app">
            Your Next.js app
            <Inner>clientdb route + permissions.ts</Inner>
          </Box>
          <Arrow>⇄</Arrow>
          <Box data-kind="db">Your Postgres</Box>
        </Diagram>
        <Grid>
          {POINTS.map(({ icon: Icon, title, text }) => (
            <Point key={title}>
              <Icon aria-hidden />
              <PointTitle>{title}</PointTitle>
              <PointText>{text}</PointText>
            </Point>
          ))}
        </Grid>
        <Note>
          <InfoIcon aria-hidden />
          <p>
            <strong>A note on bookkeeping tables.</strong> clientdb adds a few tables of its own to your database. They
            record what each device has already received and power realtime updates. It also adds small triggers to
            your synced tables that note which rows changed. Only the sync engine reads and writes its tables; your own
            tables, rows and columns are never changed.
          </p>
        </Note>
      </Container>
    </Section>
  );
}

const Diagram = styled.div`
  ${theme.flex.wrap.alignCenter.justifyCenter.gap("related")}
  margin-bottom: ${theme.gap.section};
`;

const Box = styled.div`
  ${theme.flex.column.alignCenter.gap("tight")}
  padding: ${theme.size(4)} ${theme.size(5)};
  border-radius: ${theme.radius.lg};
  border: 1px solid ${theme.color.border};
  ${theme.color.canvas.asBg}
  ${theme.type.body.medium}

  &[data-kind="app"] {
    border-color: ${theme.color.brand.alpha(40)};
  }
`;

const Inner = styled.span`
  padding: ${theme.size(1)} ${theme.size(2.5)};
  border-radius: ${theme.radius.md};
  ${theme.color.brandTint.asBg}
  ${theme.color.brand.asColor}
  ${theme.type.caption.medium}
`;

const Arrow = styled.span`
  ${theme.type.title}
  ${theme.color.textSecondary.asColor}
`;

const Grid = styled.div`
  ${theme.grid.gap("related")}
  ${theme.media.sm} {
    ${theme.grid.columns(2)}
  }
  ${theme.media.lg} {
    ${theme.grid.columns(4)}
  }
`;

const Point = styled.div`
  ${theme.flex.column.gap("inline")}
  ${theme.surface.panel.padding}
  ${theme.color.canvas.asBg}

  & > svg {
    width: ${theme.size(5)};
    height: ${theme.size(5)};
    ${theme.color.brand.asColor}
  }
`;

const Note = styled.div`
  ${theme.flex.alignStart.gap("related")}
  max-width: ${theme.size(200)};
  margin: ${theme.gap.block} auto 0;
  padding: ${theme.size(4)} ${theme.size(5)};
  border-radius: ${theme.radius.lg};
  ${theme.color.brandTint.asBg}
  ${theme.type.body.secondary.pretty}

  & > svg {
    flex-shrink: 0;
    width: ${theme.size(5)};
    height: ${theme.size(5)};
    margin-top: ${theme.size(0.25)};
    ${theme.color.brand.asColor}
  }
  strong {
    ${theme.color.text.asColor}
    font-weight: 600;
  }
`;

const PointTitle = styled.h3`
  ${theme.type.heading}
`;

const PointText = styled.p`
  ${theme.type.body.secondary.pretty}
`;
