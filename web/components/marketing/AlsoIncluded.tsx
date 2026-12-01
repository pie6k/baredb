"use client";

import { BotIcon, CloudOffIcon, RadioIcon, SmartphoneIcon, Undo2Icon, type LucideIcon } from "lucide-react";
import Link from "next/link";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { CodeFrame } from "../CodeFrame";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

const ITEMS: { icon: LucideIcon; title: string; text: string; href: string }[] = [
  {
    icon: CloudOffIcon,
    title: "Works offline",
    text: "Data and unsaved changes are kept in the browser. Reopen the tab offline and everything is there; changes upload when you're back.",
    href: "/docs/storage",
  },
  {
    icon: Undo2Icon,
    title: "Undo built in",
    text: "db.undo() and db.redo() for every change, including deletes. It won't overwrite what a teammate changed in the meantime.",
    href: "/docs/client/transactions",
  },
  {
    icon: RadioIcon,
    title: "Realtime when you want it",
    text: "Start with plain HTTP in your Next.js app. Turn on a WebSocket later and changes arrive in milliseconds.",
    href: "/docs/transports/websocket",
  },
  {
    icon: BotIcon,
    title: "Easy for AI agents",
    text: "One small API and one permissions file, so coding agents get it right. The docs ship as llms.txt.",
    href: "/llms.txt",
  },
];

export function AlsoIncluded({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="also-title" id="also">
      <Container>
        <SectionHeader id="also-title" eyebrow="Also included" title="The details are already handled." />
        <Grid>
          {ITEMS.map(({ icon: Icon, title, text, href }) => (
            <Item key={title} href={href}>
              <Icon aria-hidden />
              <ItemTitle>{title}</ItemTitle>
              <ItemText>{text}</ItemText>
            </Item>
          ))}
        </Grid>
        <Native>
          <NativeCopy>
            <SmartphoneIcon aria-hidden />
            <ItemTitle>A native iPhone and Mac client</ItemTitle>
            <ItemText>
              The same data, the same permissions, in SwiftUI. Models are generated from your schema, data is stored in
              SQLite, and views update on their own.
            </ItemText>
            <SwiftLink href="/docs/swift">Swift docs →</SwiftLink>
          </NativeCopy>
          <CodeFrame html={snippets.swift.html} title={snippets.swift.title} />
        </Native>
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
    ${theme.grid.columns(4)}
  }
`;

const Item = styled(Link)`
  ${theme.flex.column.gap("inline")}
  ${theme.surface.panel.padding}
  ${theme.color.canvas.asBg}
  ${theme.motion.transition("colors")}
  ${theme.state.hover(`border-color: ${theme.color.brand.alpha(45)};`)}

  & > svg {
    width: ${theme.size(5)};
    height: ${theme.size(5)};
    ${theme.color.brand.asColor}
  }
`;

const ItemTitle = styled.h3`
  ${theme.type.heading}
`;

const ItemText = styled.p`
  ${theme.type.body.secondary.pretty}
`;

const Native = styled.div`
  ${theme.grid.gap("block")}
  margin-top: ${theme.gap.related};
  ${theme.surface.panel.padding}
  ${theme.color.canvas.asBg}
  ${theme.media.lg} {
    ${theme.grid.columns("minmax(0, 0.8fr) minmax(0, 1.2fr)").alignCenter}
  }
`;

const NativeCopy = styled.div`
  ${theme.flex.column.gap("inline")}
  & > svg {
    width: ${theme.size(5)};
    height: ${theme.size(5)};
    ${theme.color.brand.asColor}
  }
`;

const SwiftLink = styled(Link)`
  ${theme.type.body.medium}
  ${theme.color.brand.asColor}
  ${theme.state.underlineOnHover}
`;
