"use client";

import Link from "next/link";
import styled from "styled-components";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/components/Tabs";
import { theme } from "../../ui/theme";
import { CodeFrame } from "../CodeFrame";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets, SnippetName } from "./snippets";

const STEPS: { value: string; label: string; title: string; text: string; snippets: SnippetName[]; href: string }[] = [
  {
    value: "schema",
    label: "1 · Schema",
    title: "Point clientdb at schema.prisma",
    text: "A Prisma generator writes your datamodel as plain typed data. fromPrisma turns it into a clientdb schema: models, nullability, defaults, relations and delete behaviour, all inferred. Mark secret columns and owned children; nothing else to declare.",
    snippets: ["prismaSchema", "schema"],
    href: "/docs/schema/prisma",
  },
  {
    value: "permissions",
    label: "2 · Permissions",
    title: "Say who may read and write, once",
    text: "Read rules are typed against your relations and compile into groups. Write rules check every transaction before and after the change. This file is nearly the only server code you write.",
    snippets: ["permissions"],
    href: "/docs/server/permissions",
  },
  {
    value: "server",
    label: "3 · Route handler",
    title: "Mount it in a Next.js route",
    text: "The handler serves bootstrap, pull, push and partial loads over plain HTTP. Writes are sequenced inline under an advisory lock, so serverless instances need no background worker. Want instant push? Add the WebSocket server later; it shares the same log.",
    snippets: ["route"],
    href: "/docs/transports/http",
  },
  {
    value: "client",
    label: "4 · Client",
    title: "Query like it's all local, because it is",
    text: "The client starts from IndexedDB, resumes from its last sync id, and keeps a live replica. Queries are synchronous and maintained incrementally; writes are optimistic, undoable and confirmed or rolled back by the server.",
    snippets: ["client", "component"],
    href: "/docs/client/queries",
  },
];

export function HowItWorks({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="how-title" id="how-it-works">
      <Container>
        <SectionHeader
          id="how-title"
          eyebrow="How it works"
          title="Add sync to an existing Next.js + Prisma app."
          lead="Four files. No new database, no replication slots, no hand-written invalidation."
        />
        <Tabs defaultValue="schema">
          <StepList>
            {STEPS.map((step) => (
              <StepTrigger key={step.value} value={step.value}>
                {step.label}
              </StepTrigger>
            ))}
          </StepList>
          {STEPS.map((step) => (
            <StepContent key={step.value} value={step.value}>
              <StepCopy>
                <StepTitle>{step.title}</StepTitle>
                <StepText>{step.text}</StepText>
                <StepLink href={step.href}>Read the docs →</StepLink>
              </StepCopy>
              <StepCode>
                {step.snippets.map((name) => (
                  <CodeFrame key={name} html={snippets[name].html} title={snippets[name].title} />
                ))}
              </StepCode>
            </StepContent>
          ))}
        </Tabs>
      </Container>
    </Section>
  );
}

const StepList = styled(TabsList)`
  max-width: 100%;
  overflow-x: auto;
  margin-inline: auto;
  margin-bottom: ${theme.gap.section};
`;

const StepTrigger = styled(TabsTrigger)`
  padding-inline: ${theme.size(3)};
`;

const StepContent = styled(TabsContent)`
  ${theme.grid.gap("section")}

  ${theme.media.lg} {
    ${theme.grid.columns("minmax(0, 0.8fr) minmax(0, 1.2fr)").alignStart}
  }
`;

const StepCopy = styled.div`
  ${theme.flex.column.gap("related")}

  ${theme.media.lg} {
    position: sticky;
    top: ${theme.size(24)};
    padding-top: ${theme.size(4)};
  }
`;

const StepTitle = styled.h3`
  ${theme.type.pageTitle.tracking("tight")}
`;

const StepText = styled.p`
  ${theme.type.bodyLarge.secondary.pretty}
`;

const StepLink = styled(Link)`
  ${theme.type.body.medium}
  ${theme.color.brand.asColor}
  ${theme.state.underlineOnHover}
`;

const StepCode = styled.div`
  ${theme.flex.column.gap("related")}
  min-width: 0;
`;
