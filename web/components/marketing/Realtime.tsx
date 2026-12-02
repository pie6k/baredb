"use client";

import { RadioIcon, RefreshCwIcon, ServerIcon, type LucideIcon } from "lucide-react";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { CodeFrame } from "../CodeFrame";
import { TwoDevicesDemo } from "../demos/TwoDevicesDemo";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

const POINTS: { icon: LucideIcon; title: string; text: string }[] = [
  {
    icon: RadioIcon,
    title: "Pushed as it happens",
    text: "With realtime on, changes travel over a WebSocket. A saved change reaches other open apps in about 2 ms, plus network time.",
  },
  {
    icon: ServerIcon,
    title: "Or no sockets at all",
    text: "On serverless hosts like Vercel, apps sync over plain HTTP: on load, when the tab gets focus, and after each change.",
  },
  {
    icon: RefreshCwIcon,
    title: "Catches up on its own",
    text: "After a lost connection or a closed laptop, the app fetches only what it missed, then carries on.",
  },
];

export function Realtime({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="realtime-title" id="realtime">
      <Container>
        <SectionHeader
          id="realtime-title"
          eyebrow="Live updates"
          title="Realtime: every change shows up on every screen."
          lead="When someone changes something, everyone who can see it gets the change, without refreshing. Nothing to build: it's how clientdb syncs."
        />
        <DemoArea>
          <DemoLabel>
            <LiveDot aria-hidden /> Try it: this is the real clientdb client running in your browser. Check a task on one
            device and watch the other.
          </DemoLabel>
          <TwoDevicesDemo />
        </DemoArea>
        <Bottom>
          <Points>
            {POINTS.map(({ icon: Icon, title, text }) => (
              <Point key={title}>
                <Icon aria-hidden />
                <div>
                  <PointTitle>{title}</PointTitle>
                  <PointText>{text}</PointText>
                </div>
              </Point>
            ))}
          </Points>
          <CodeFrame wrap html={snippets.realtimeClient.html} title={snippets.realtimeClient.title} />
        </Bottom>
      </Container>
    </Section>
  );
}

const DemoArea = styled.div`
  ${theme.flex.column.gap("related")}
  width: 100%;
  max-width: ${theme.size(240)};
  margin-inline: auto;
`;

const DemoLabel = styled.p`
  ${theme.flex.alignCenter.justifyCenter.gap("inline")}
  ${theme.type.body.secondary.center.balance}
`;

const LiveDot = styled.span`
  flex-shrink: 0;
  width: ${theme.size(2)};
  height: ${theme.size(2)};
  border-radius: ${theme.radius.full};
  ${theme.color.success.asBg}
  box-shadow: 0 0 0 4px ${theme.color.success.alpha(20)};
`;

const Bottom = styled.div`
  ${theme.grid.gap("block")}
  margin-top: ${theme.gap.section};

  ${theme.media.lg} {
    ${theme.grid.columns("minmax(0, 1fr) minmax(0, 1fr)").alignCenter}
  }
`;

const Points = styled.ul`
  ${theme.flex.column.gap("block")}
`;

const Point = styled.li`
  ${theme.flex.alignStart.gap("related")}

  & > svg {
    flex-shrink: 0;
    width: ${theme.size(5)};
    height: ${theme.size(5)};
    margin-top: ${theme.size(0.5)};
    ${theme.color.brand.asColor}
  }
`;

const PointTitle = styled.h3`
  ${theme.type.heading}
`;

const PointText = styled.p`
  ${theme.type.body.secondary.pretty}
`;
