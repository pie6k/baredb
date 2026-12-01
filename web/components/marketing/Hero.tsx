"use client";

import { ArrowRightIcon } from "lucide-react";
import Link from "next/link";
import styled from "styled-components";
import { Button } from "../../ui/components/Button";
import { theme } from "../../ui/theme";
import { TwoDevicesDemo } from "../demos/TwoDevicesDemo";
import { Container, Lead } from "./primitives";

export function Hero() {
  return (
    <Backdrop aria-labelledby="hero-title">
      <Layout>
        <Copy>
          <Title id="hero-title">
            Make your app feel <Accent>instant</Accent>.
          </Title>
          <HeroLead>
            clientdb keeps each user&rsquo;s data in their browser and in sync with your Postgres. Your UI reads and writes
            it like local variables, with no loading spinners, and your backend shrinks to a single permissions file.
          </HeroLead>
          <Actions>
            <Button size="lg" asChild>
              <Link href="/docs/quick-start">
                Add it to your app <ArrowRightIcon />
              </Link>
            </Button>
            <Button size="lg" variant="outline" asChild>
              <Link href="/docs/how-it-works">How it works</Link>
            </Button>
          </Actions>
          <Fit>Works with Next.js, Prisma and any Postgres, including Neon.</Fit>
        </Copy>
        <DemoArea>
          <DemoLabel>
            <LiveDot aria-hidden /> Try it: this is the real clientdb client running in your browser. Check a task on one
            device and watch the other.
          </DemoLabel>
          <TwoDevicesDemo />
        </DemoArea>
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
    z-index: -1;
    background-image:
      linear-gradient(${theme.color.border.alpha(60)} 1px, transparent 1px),
      linear-gradient(90deg, ${theme.color.border.alpha(60)} 1px, transparent 1px);
    background-size: ${theme.size(12)} ${theme.size(12)};
    mask-image: radial-gradient(ellipse 70% 50% at 50% 20%, ${theme.color.canvas}, transparent 75%);
  }
  &::after {
    content: "";
    position: absolute;
    z-index: -1;
    top: 30%;
    left: 20%;
    width: 60%;
    height: 50%;
    background: radial-gradient(closest-side, ${theme.color.brand.alpha(14)}, transparent);
    filter: blur(40px);
  }
`;

const Layout = styled(Container)`
  ${theme.flex.column.gap("region")}
  padding-block: ${theme.size(16)} ${theme.inset.band};

  ${theme.media.lg} {
    padding-top: ${theme.size(20)};
  }
`;

const Copy = styled.div`
  ${theme.flex.column.alignCenter.gap("block")}
  max-width: ${theme.size(190)};
  margin-inline: auto;
  text-align: center;
`;

const Title = styled.h1`
  ${theme.type.hero.balance}
`;

const Accent = styled.span`
  ${theme.color.brand.asColor}
`;

const HeroLead = styled(Lead)`
  max-width: ${theme.size(160)};
`;

const Actions = styled.div`
  ${theme.flex.wrap.justifyCenter.gap("inline")}
`;

const Fit = styled.p`
  ${theme.type.body.secondary}
`;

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
