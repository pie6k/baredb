"use client";

import Link from "next/link";
import {
  ArrowRightIcon,
  ArrowUpFromLineIcon,
  CloudOffIcon,
  GitMergeIcon,
  LayersIcon,
  PanelsTopLeftIcon,
  Undo2Icon,
  type LucideIcon,
} from "lucide-react";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { Button } from "../../ui/components/Button";
import { Container, Section, SectionHeader } from "./primitives";

const POINTS: { icon: LucideIcon; title: string; text: string }[] = [
  {
    icon: CloudOffIcon,
    title: "Opens instantly, even offline",
    text: "Data is saved on the device (IndexedDB in browsers, SQLite on iPhone and Mac), so the app starts from it before any request.",
  },
  {
    icon: ArrowUpFromLineIcon,
    title: "Changes wait in a queue",
    text: "Each change is saved on the device right away, so it survives closing the tab. When the connection is back, the queue is sent in order, and the server applies each change exactly once.",
  },
  {
    icon: GitMergeIcon,
    title: "Conflicts resolve per field",
    text: "Two people editing different fields of the same todo never conflict. If both change the same field, the last one saved wins, and every device ends up with the same result.",
  },
  {
    icon: LayersIcon,
    title: "Your edits stay on top",
    text: "Teammates' changes keep arriving while yours wait to be sent. Yours are re-applied on top, so the screen never jumps back.",
  },
  {
    icon: Undo2Icon,
    title: "Refused changes roll back",
    text: "If the server refuses a change, for example because the user lost access while offline, it disappears from the screen and you get a callback to tell the user.",
  },
  {
    icon: PanelsTopLeftIcon,
    title: "Tabs share one connection",
    text: "With several tabs open, one syncs for all of them. Close it, and another takes over without losing anything.",
  },
];

export function Offline() {
  return (
    <Section aria-labelledby="offline-title" id="offline">
      <Container>
        <SectionHeader
          id="offline-title"
          eyebrow="No connection needed"
          title="Offline first, with nothing to build."
          lead="Your app reads and writes data on the device, so losing the network changes nothing for the user. Changes wait on the device and are sent when the connection is back."
        />
        <Grid>
          {POINTS.map(({ icon: Icon, title, text }) => (
            <Point key={title}>
              <Icon aria-hidden />
              <PointTitle>{title}</PointTitle>
              <PointText>{text}</PointText>
            </Point>
          ))}
        </Grid>
        <More>
          <Button size="lg" variant="outline" asChild>
            <Link href="/docs/storage">
              Read the docs <ArrowRightIcon />
            </Link>
          </Button>
        </More>
      </Container>
    </Section>
  );
}

const Grid = styled.div`
  ${theme.grid.gap("related")}
  ${theme.media.sm} {
    ${theme.grid.columns(2)}
  }
  ${theme.media.lg} {
    ${theme.grid.columns(3)}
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

const PointTitle = styled.h3`
  ${theme.type.heading}
`;

const PointText = styled.p`
  ${theme.type.body.secondary.pretty}
`;

const More = styled.div`
  ${theme.flex.justifyCenter}
  margin-top: ${theme.gap.block};
`;
