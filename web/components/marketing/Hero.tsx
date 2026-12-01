"use client";

import { ArrowRightIcon, CheckIcon } from "lucide-react";
import Link from "next/link";
import styled from "styled-components";
import { Badge } from "../../ui/components/Badge";
import { Button } from "../../ui/components/Button";
import { theme } from "../../ui/theme";
import { CodeFrame } from "../CodeFrame";
import { Container, Lead } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

const PROMISES = ["Prisma stays the source of truth", "Works in plain Next.js route handlers", "Web and Swift clients"];

export function Hero({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Backdrop aria-labelledby="hero-title">
      <Layout>
        <Copy>
          <HeroBadge variant="outline">
            <Dot aria-hidden /> Local-first sync engine for Postgres
          </HeroBadge>
          <Title id="hero-title">
            Your Postgres, <Accent>live</Accent> in every client.
          </Title>
          <HeroLead>
            Every browser tab and iPhone holds a fast, offline-capable replica of exactly the rows its user may read.
            Write one typed permissions file; clientdb turns every write, promotion and removal into precise sync
            deltas.
          </HeroLead>
          <Actions>
            <Button size="lg" asChild>
              <Link href="/docs/quick-start">
                Get started <ArrowRightIcon />
              </Link>
            </Button>
            <Button size="lg" variant="outline" asChild>
              <Link href="#playground">See permissions sync</Link>
            </Button>
          </Actions>
          <Promises>
            {PROMISES.map((promise) => (
              <li key={promise}>
                <CheckIcon aria-hidden />
                {promise}
              </li>
            ))}
          </Promises>
        </Copy>
        <Visual>
          <BackCode html={snippets.heroPermissions.html} title={snippets.heroPermissions.title} />
          <FrontCode html={snippets.heroComponent.html} title={snippets.heroComponent.title} />
        </Visual>
      </Layout>
    </Backdrop>
  );
}

const Backdrop = styled.section`
  position: relative;
  overflow: hidden;
  isolation: isolate;

  &::before {
    content: "";
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(${theme.color.border.alpha(60)} 1px, transparent 1px),
      linear-gradient(90deg, ${theme.color.border.alpha(60)} 1px, transparent 1px);
    background-size: ${theme.size(12)} ${theme.size(12)};
    mask-image: radial-gradient(ellipse 80% 60% at 70% 30%, ${theme.color.canvas}, transparent 75%);
  }

  &::after {
    content: "";
    position: absolute;
    z-index: -1;
    top: -20%;
    right: -10%;
    width: 60%;
    height: 80%;
    background: radial-gradient(closest-side, ${theme.color.brand.alpha(16)}, transparent);
    filter: blur(40px);
  }
`;

const Layout = styled(Container)`
  position: relative;
  ${theme.grid.gap("region")}
  padding-block: ${theme.size(16)} ${theme.inset.band};

  ${theme.media.lg} {
    ${theme.grid.columns("minmax(0, 0.95fr) minmax(0, 1.05fr)").alignCenter}
    padding-top: ${theme.size(20)};
  }
`;

const Copy = styled.div`
  ${theme.flex.column.alignStart.gap("block")}
`;

const HeroBadge = styled(Badge)`
  ${theme.color.canvas.asBg}
  padding-block: ${theme.size(1)};
  padding-inline: ${theme.size(3)};
`;

const Dot = styled.span`
  width: ${theme.size(1.5)};
  height: ${theme.size(1.5)};
  border-radius: ${theme.radius.full};
  ${theme.color.success.asBg}
  box-shadow: 0 0 0 3px ${theme.color.success.alpha(25)};
`;

const Title = styled.h1`
  ${theme.type.hero.balance}
`;

const Accent = styled.span`
  ${theme.color.brand.asColor}
`;

const HeroLead = styled(Lead)`
  max-width: ${theme.size(136)};
`;

const Actions = styled.div`
  ${theme.flex.wrap.gap("inline")}
`;

const Promises = styled.ul`
  ${theme.flex.wrap.rowGap("inline").columnGap("block")}
  ${theme.type.body.secondary}

  li {
    ${theme.flex.alignCenter.gap("inline")}
  }

  ${theme.icon.size(theme.size(4))}
  ${theme.icon.color(theme.color.brand)}
`;

const Visual = styled.div`
  position: relative;
  min-width: 0;
  ${theme.grid}
  padding-bottom: ${theme.size(24)};
`;

const BackCode = styled(CodeFrame)`
  grid-area: 1 / 1;
  ${theme.elevation.showcase}
  & pre {
    font-size: 0.75rem !important;
  }
`;

const FrontCode = styled(CodeFrame)`
  grid-area: 1 / 1;
  align-self: end;
  justify-self: end;
  width: min(86%, ${theme.size(120)});
  margin-bottom: calc(-1 * ${theme.size(24)});
  ${theme.color.canvas.asBg}
  ${theme.elevation.showcase}
  & pre {
    font-size: 0.75rem !important;
  }
`;
