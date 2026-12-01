"use client";

import { ArrowRightIcon } from "lucide-react";
import Link from "next/link";
import styled from "styled-components";
import { Button } from "../../ui/components/Button";
import { theme } from "../../ui/theme";
import { GitHubIcon } from "../GitHubIcon";
import { GITHUB_URL } from "../site";
import { Container, Headline, Lead, Section } from "./primitives";

export function ClosingCta() {
  return (
    <Section aria-labelledby="cta-title">
      <Container>
        <Box>
          <Headline id="cta-title">Make your app feel instant.</Headline>
          <Lead>Start with the quick start: an existing Next.js and Prisma app, synced in an afternoon.</Lead>
          <Actions>
            <Button size="lg" asChild>
              <Link href="/docs/quick-start">
                Read the quick start <ArrowRightIcon />
              </Link>
            </Button>
            <Button size="lg" variant="outline" asChild>
              <a href={GITHUB_URL} target="_blank" rel="noreferrer">
                <GitHubIcon /> View on GitHub
              </a>
            </Button>
          </Actions>
        </Box>
      </Container>
    </Section>
  );
}

const Box = styled.div`
  ${theme.flex.column.alignCenter.gap("block")}
  max-width: ${theme.container.narrow};
  margin-inline: auto;
  text-align: center;
`;

const Actions = styled.div`
  ${theme.flex.wrap.justifyCenter.gap("inline")}
`;
