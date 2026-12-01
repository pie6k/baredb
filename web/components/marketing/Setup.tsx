"use client";

import Link from "next/link";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { CodeFrame } from "../CodeFrame";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets, SnippetName } from "./snippets";

const STEPS: { title: string; text: string; snippets: SnippetName[] }[] = [
  {
    title: "Point it at your Prisma schema",
    text: "Add a generator. clientdb reads your models, fields and relations from schema.prisma. Your tables stay exactly as they are.",
    snippets: ["setupPrisma", "setupSchema"],
  },
  {
    title: "Say who can see and change what",
    text: "One file of rules, typed against your models. This replaces the checks you'd otherwise copy into every endpoint.",
    snippets: ["setupPermissions"],
  },
  {
    title: "Add one route, then use it in React",
    text: "A single Next.js route handler serves everything. In your components, data is just there: no fetching, no loading states.",
    snippets: ["setupRoute", "setupClient"],
  },
];

export function Setup({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="setup-title" id="setup">
      <Container>
        <SectionHeader
          id="setup-title"
          eyebrow="Works with what you have"
          title="Add it to your Next.js + Prisma app in three steps."
          lead="No new database and no extra service to run. clientdb lives inside your app and talks to the Postgres you already use, Neon included."
        />
        <Steps>
          {STEPS.map((step, index) => (
            <Step key={step.title}>
              <StepCopy>
                <Number aria-hidden>{index + 1}</Number>
                <StepTitle>{step.title}</StepTitle>
                <StepText>{step.text}</StepText>
              </StepCopy>
              <StepCode>
                {step.snippets.map((name) => (
                  <CodeFrame wrap key={name} html={snippets[name].html} title={snippets[name].title} />
                ))}
              </StepCode>
            </Step>
          ))}
        </Steps>
        <More>
          The <Link href="/docs/quick-start">quick start</Link> walks through each step with your existing app, including
          rows that already exist and writes your server makes.
        </More>
      </Container>
    </Section>
  );
}

const Steps = styled.ol`
  ${theme.flex.column.gap("section")}
`;

const Step = styled.li`
  ${theme.grid.gap("block")}
  ${theme.media.lg} {
    ${theme.grid.columns("minmax(0, 0.75fr) minmax(0, 1.25fr)").alignStart}
  }
`;

const StepCopy = styled.div`
  ${theme.flex.column.gap("inline")}
`;

const Number = styled.span`
  ${theme.flex.center}
  width: ${theme.size(8)};
  height: ${theme.size(8)};
  border-radius: ${theme.radius.full};
  ${theme.color.brandTint.asBg}
  ${theme.color.brand.asColor}
  ${theme.type.body.semibold}
`;

const StepTitle = styled.h3`
  ${theme.type.title}
`;

const StepText = styled.p`
  ${theme.type.bodyLarge.secondary.pretty}
`;

const StepCode = styled.div`
  ${theme.flex.column.gap("related")}
  min-width: 0;
`;

const More = styled.p`
  margin-top: ${theme.gap.section};
  ${theme.type.bodyLarge.secondary.center}
  a {
    ${theme.color.brand.asColor}
    ${theme.state.underlineOnHover}
  }
`;
