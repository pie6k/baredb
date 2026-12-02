"use client";

import { FileCheckIcon, LayersIcon, ShieldCheckIcon, ZapIcon, type LucideIcon } from "lucide-react";
import styled from "styled-components";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/components/Tabs";
import { theme } from "../../ui/theme";
import { CodeTabs } from "./CodeTabs";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

const POINTS: { icon: LucideIcon; title: string; text: string }[] = [
  {
    icon: FileCheckIcon,
    title: "One set of rules instead of many endpoints",
    text: "Every endpoint normally repeats the same checks: who is this user, which project are they in, are they an admin. clientdb replaces all of that code with one set of permission rules, one small file per model.",
  },
  {
    icon: ShieldCheckIcon,
    title: "No endpoint to forget",
    text: "There is no endpoint where someone can forget a check. Every read and every write, from every device, goes through the same rules.",
  },
  {
    icon: ZapIcon,
    title: "Fetched once, used by every screen",
    text: "Normally two screens that show the same todos each call the server and each show a spinner. With clientdb the data is fetched once, and every screen queries it on the device, instantly.",
  },
  {
    icon: LayersIcon,
    title: "Feels like raw data, secure by design",
    text: "Your code reads and changes data like plain objects. Yet a device only ever holds the rows its user may see, and the server checks every change.",
  },
];

export function RemoveEndpoints({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="endpoints-title" id="endpoints">
      <Container>
        <SectionHeader
          id="endpoints-title"
          eyebrow="Less code"
          title="Remove all your endpoints."
          lead="Normally, every endpoint checks permissions on its own, and every screen fetches, waits and refetches. With clientdb, permissions are defined once, and screens read data that's already on the device."
        />
        <Points>
          {POINTS.map(({ icon: Icon, title, text }) => (
            <Point key={title}>
              <Icon aria-hidden />
              <PointTitle>{title}</PointTitle>
              <PointText>{text}</PointText>
            </Point>
          ))}
        </Points>
        <Tabs defaultValue="normal">
          <TabRow>
            <TabsList>
              <TabsTrigger value="normal">Normal backend</TabsTrigger>
              <TabsTrigger value="clientdb">clientdb</TabsTrigger>
            </TabsList>
          </TabRow>
          <TabsContent value="normal">
            <CodeTabs
              label="Normal backend files"
              snippets={snippets}
              tabs={[
                {
                  id: "query",
                  label: "Query",
                  badge: "Checks permissions",
                  description: "An endpoint to list a project's todos. It checks membership, and hides private todos from non-admins.",
                  files: ["normalQuery"],
                },
                {
                  id: "mutation",
                  label: "Mutation",
                  badge: "Checks permissions again",
                  description: "An endpoint to check off a todo. The same rules, written again in a slightly different way.",
                  files: ["normalMutation"],
                },
                {
                  id: "view",
                  label: "View",
                  description: "The screen fetches the list, shows a spinner and errors, and refetches after every change.",
                  files: ["normalView"],
                },
              ]}
            />
          </TabsContent>
          <TabsContent value="clientdb">
            <CodeTabs
              label="clientdb files"
              snippets={snippets}
              tabs={[
                {
                  id: "permissions",
                  label: "Permissions",
                  badge: "Defined once",
                  description:
                    "Who can see and change what, for every model. Every read and every write, from every device, goes through these rules.",
                  files: ["permissionsBase", "permissionsTodo", "permissionsIndex"],
                },
                {
                  id: "view",
                  label: "View",
                  description:
                    "The screen reads todos that are already on the device. Checking one off shows at once and saves in the background. Shown with live() and with the useLive() hook.",
                  files: ["clientLive", "clientUseLive"],
                },
              ]}
            />
          </TabsContent>
        </Tabs>
      </Container>
    </Section>
  );
}

const Points = styled.div`
  ${theme.grid.gap("related")}
  margin-bottom: ${theme.gap.section};
  ${theme.media.sm} {
    ${theme.grid.columns(2)}
  }
  ${theme.media.xl} {
    ${theme.grid.columns(4)}
  }
`;

const Point = styled.div`
  ${theme.flex.column.gap("inline")}
  ${theme.surface.panel.padding}
  ${theme.color.canvas.asBg}

  & > svg {
    width: ${theme.size(5)};
    height: ${theme.size(5)};
    ${theme.color.brand.asColor}
  }
`;

const PointTitle = styled.h3`
  ${theme.type.heading}
`;

const PointText = styled.p`
  ${theme.type.body.secondary.pretty}
`;

const TabRow = styled.div`
  ${theme.flex.justifyCenter}
  margin-bottom: ${theme.gap.block};
`;
