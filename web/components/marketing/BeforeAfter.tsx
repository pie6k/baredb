"use client";

import { CheckIcon, XIcon } from "lucide-react";
import styled from "styled-components";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/components/Tabs";
import { theme } from "../../ui/theme";
import { CodeFrame } from "../CodeFrame";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

const TODAY = [
  "An API route for every read and every write",
  "Loading spinners, because every click waits for the server",
  "Caches you refresh by hand: invalidate, refetch, poll",
  "Permission checks copied into every endpoint",
];

const WITH = [
  "One permissions file instead of endpoints",
  "Reads come from memory, so screens render immediately",
  "Changes reach every open tab and device on their own",
  "The same rules decide what each user can read and write",
];

export function BeforeAfter({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="before-after-title" id="before-after">
      <Container>
        <SectionHeader
          id="before-after-title"
          eyebrow="The same feature, two ways"
          title="Delete your API layer."
          lead="Here is a team issue list where people can rename issues, and only admins see hidden ones. First the way most apps build it today, then with clientdb."
        />
        <Compare>
          <Side>
            <SideTitle data-kind="today">Today</SideTitle>
            <Points>
              {TODAY.map((point) => (
                <li key={point}>
                  <XIcon aria-hidden data-kind="today" />
                  {point}
                </li>
              ))}
            </Points>
          </Side>
          <Side>
            <SideTitle data-kind="with">With clientdb</SideTitle>
            <Points>
              {WITH.map((point) => (
                <li key={point}>
                  <CheckIcon aria-hidden data-kind="with" />
                  {point}
                </li>
              ))}
            </Points>
          </Side>
        </Compare>
        <Tabs defaultValue="server">
          <TabRow>
            <TabsList>
              <TabsTrigger value="server">Your server</TabsTrigger>
              <TabsTrigger value="client">Your React code</TabsTrigger>
            </TabsList>
          </TabRow>
          <TabsContent value="server">
            <Code>
              <Column>
                <Caption>Today: endpoints, each with its own query and permission checks</Caption>
                <CodeFrame wrap html={snippets.beforeServer.html} title={snippets.beforeServer.title} />
              </Column>
              <Column>
                <Caption>With clientdb: who may see and change what, once</Caption>
                <CodeFrame wrap html={snippets.afterServer.html} title={snippets.afterServer.title} />
                <CodeFrame wrap html={snippets.afterRoute.html} title={snippets.afterRoute.title} />
              </Column>
            </Code>
          </TabsContent>
          <TabsContent value="client">
            <Code>
              <Column>
                <Caption>Today: fetching, loading states, optimistic updates and cache invalidation</Caption>
                <CodeFrame wrap html={snippets.beforeClient.html} title={snippets.beforeClient.title} />
              </Column>
              <Column>
                <Caption>With clientdb: read and write like local data</Caption>
                <CodeFrame wrap html={snippets.afterClient.html} title={snippets.afterClient.title} />
                <Note>
                  The rename shows on screen immediately and is saved in the background. If the server refuses it, the
                  screen goes back on its own. Other tabs and teammates see it without refreshing.
                </Note>
              </Column>
            </Code>
          </TabsContent>
        </Tabs>
      </Container>
    </Section>
  );
}

const Compare = styled.div`
  ${theme.grid.gap("related")}
  margin-bottom: ${theme.gap.section};
  ${theme.media.md} {
    ${theme.grid.columns(2)}
  }
`;

const Side = styled.div`
  ${theme.flex.column.gap("related")}
  ${theme.surface.panel.padding}
  ${theme.color.canvas.asBg}
`;

const SideTitle = styled.h3`
  ${theme.type.heading}
  &[data-kind="with"] {
    ${theme.color.brand.asColor}
  }
`;

const Points = styled.ul`
  ${theme.flex.column.gap("inline")}
  ${theme.type.body.secondary}
  li {
    ${theme.flex.alignStart.gap("inline")}
  }
  svg {
    flex-shrink: 0;
    width: ${theme.size(4)};
    height: ${theme.size(4)};
    margin-top: ${theme.size(0.5)};
  }
  svg[data-kind="today"] {
    ${theme.color.danger.asColor}
  }
  svg[data-kind="with"] {
    ${theme.color.success.asColor}
  }
`;

const TabRow = styled.div`
  ${theme.flex.justifyCenter}
  margin-bottom: ${theme.gap.block};
`;

const Code = styled.div`
  ${theme.grid.gap("block")}
  ${theme.media.lg} {
    ${theme.grid.columns(2).alignStart}
  }
`;

const Column = styled.div`
  ${theme.flex.column.gap("related")}
  min-width: 0;
`;

const Caption = styled.p`
  ${theme.type.body.medium.secondary}
`;

const Note = styled.p`
  ${theme.type.body.secondary.pretty}
  padding: ${theme.size(3)} ${theme.size(4)};
  border-radius: ${theme.radius.lg};
  ${theme.color.brandTint.asBg}
`;
