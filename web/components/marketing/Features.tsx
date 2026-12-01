"use client";

import {
  ActivityIcon,
  AtomIcon,
  DatabaseIcon,
  FlaskConicalIcon,
  ServerIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { Container, Section, SectionHeader } from "./primitives";

const FEATURES: { icon: LucideIcon; title: string; text: string; href: string }[] = [
  {
    icon: ZapIcon,
    title: "Local-first by default",
    text: "Reads are synchronous and come from memory. Writes apply instantly, persist to IndexedDB, survive reloads and go out when the network is back. Tabs share one connection.",
    href: "/docs/storage",
  },
  {
    icon: ActivityIcon,
    title: "Linear-style sync",
    text: "One ordered, gap-free log per tenant. Clients resume from a sync id and get a compacted catch-up: only the latest state of each row, never superseded history.",
    href: "/docs/concepts",
  },
  {
    icon: ShieldCheckIcon,
    title: "Permissions that produce deltas",
    text: "Typed read rules compile into groups. Promote someone, hide an issue, remove a member: the engine computes who gains and who loses access, and sends exactly that.",
    href: "/docs/server/permissions",
  },
  {
    icon: DatabaseIcon,
    title: "Prisma is the source of truth",
    text: "A Prisma generator feeds a fully typed schema. Rows stay in Prisma's tables, the engine runs no DDL, and writes you make with Prisma Client sync too.",
    href: "/docs/schema/prisma",
  },
  {
    icon: ServerIcon,
    title: "A Next.js handler, no sockets",
    text: "Two exports in a route handler serve bootstrap, pull and push. Sequencing runs inline, so serverless instances on Vercel and Neon need no background process.",
    href: "/docs/transports/http",
  },
  {
    icon: AtomIcon,
    title: "Signals, MobX or React",
    text: "Fine-grained built-in signals with useLive, or flip one option and every field, relation and query becomes MobX-observable. Same types either way.",
    href: "/docs/client/reactivity",
  },
  {
    icon: SmartphoneIcon,
    title: "A native Swift client",
    text: "SwiftPM codegen, @Observable models, SQLite storage and SwiftUI @Live queries, talking to the same server with the same protocol.",
    href: "/docs/swift",
  },
  {
    icon: FlaskConicalIcon,
    title: "Checked, not hoped",
    text: "Property tests compare every simulated client with an oracle of the rules. A language-neutral spec ships conformance vectors both clients and the server pass.",
    href: "/docs/reference/protocol",
  },
];

export function Features() {
  return (
    <Section aria-labelledby="features-title" id="features">
      <Container>
        <SectionHeader
          id="features-title"
          eyebrow="Why clientdb"
          title="The sync engine you'd build if you had a year."
          lead="Instant UIs, offline writes and live collaboration, without per-endpoint queries, cache invalidation or a second source of truth for who may see what."
        />
        <Grid>
          {FEATURES.map(({ icon: Icon, title, text, href }) => (
            <Feature key={title} href={href}>
              <IconWell aria-hidden>
                <Icon />
              </IconWell>
              <FeatureTitle>{title}</FeatureTitle>
              <FeatureText>{text}</FeatureText>
            </Feature>
          ))}
        </Grid>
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

const Feature = styled(Link)`
  ${theme.flex.column.gap("inline")}
  ${theme.surface.panel.padding}
  ${theme.color.canvas.asBg}
  ${theme.motion.transition("colors")}
  ${theme.state.hover(`border-color: ${theme.color.brand.alpha(45)}; background-color: ${theme.color.brandTint};`)}
`;

const IconWell = styled.span`
  ${theme.flex.center}
  width: ${theme.size(9)};
  height: ${theme.size(9)};
  margin-bottom: ${theme.size(2)};
  border-radius: ${theme.radius.md};
  ${theme.color.brandTint.asBg}
  ${theme.color.brand.asColor}
  ${theme.icon.size(theme.size(4.5))}
`;

const FeatureTitle = styled.h3`
  ${theme.type.heading}
`;

const FeatureText = styled.p`
  ${theme.type.body.secondary.pretty}
`;
