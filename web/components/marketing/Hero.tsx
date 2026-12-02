"use client";

import { ArrowRightIcon } from "lucide-react";
import Link from "next/link";
import styled from "styled-components";
import { Button } from "../../ui/components/Button";
import { theme } from "../../ui/theme";
import { Container, Lead } from "./primitives";

export function Hero() {
  return (
    <Backdrop aria-labelledby="hero-title">
      <Layout>
        <Copy>
          <Title id="hero-title">
            End-to-end database setup <NoWrap>for apps</NoWrap>
            <WideBreak /> you and your agent will love.
          </Title>
          <HeroLead>
            Type-safe, secure backend and frontend library replacing all your data endpoints and client queries
          </HeroLead>
          <Points>
            <li>Offline first</li>
            <li>Optimistic updates</li>
            <li>Realtime ready</li>
            <li>No vendor lock</li>
            <li>Works with any Node.js server</li>
            <li>Undo built-in</li>
          </Points>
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
        </Copy>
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
    mask-image: linear-gradient(${theme.color.canvas}, transparent 70%);
  }
`;

const Layout = styled(Container)`
  padding-block: ${theme.size(16)} ${theme.inset.band};

  ${theme.media.lg} {
    padding-top: ${theme.size(20)};
  }
`;

const Copy = styled.div`
  ${theme.flex.column.alignCenter.gap("block")}
  max-width: ${theme.size(280)};
  margin-inline: auto;
  text-align: center;
`;

const Title = styled.h1`
  ${theme.type.hero.balance}
`;

const NoWrap = styled.span`
  white-space: nowrap;
`;

const WideBreak = styled.br`
  display: none;

  ${theme.media.md} {
    display: inline;
  }
`;

const HeroLead = styled(Lead)`
  max-width: ${theme.size(160)};
`;

const Points = styled.ul`
  ${theme.flex.wrap.justifyCenter}
  ${theme.type.body.secondary}
  column-gap: ${theme.size(6)};
  row-gap: ${theme.size(2)};
  max-width: ${theme.size(240)};
  padding: 0;
  list-style: none;

  li {
    ${theme.flex.alignCenter.gap("inline")}
  }

  li::before {
    content: "";
    flex-shrink: 0;
    width: ${theme.size(1.5)};
    height: ${theme.size(1.5)};
    border-radius: ${theme.radius.full};
    ${theme.color.brand.asBg}
  }
`;


const Actions = styled.div`
  ${theme.flex.wrap.justifyCenter.gap("inline")}
`;
