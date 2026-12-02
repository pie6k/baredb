"use client";

import { Tabs as TabsPrimitive } from "radix-ui";
import { useRef, type ReactNode } from "react";
import styled from "styled-components";
import { Badge } from "../../ui/components/Badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/components/Tabs";
import { theme } from "../../ui/theme";
import { Body, CodeFrame, CopyButton, Frame } from "../CodeFrame";
import type { HighlightedSnippets, SnippetName } from "./snippets";

/** One code frame with a tab per file in its header. A file's tab label is its title. */
export function CodeFiles({ files, snippets }: { files: SnippetName[]; snippets: HighlightedSnippets }) {
  const body = useRef<HTMLDivElement>(null);
  if (files.length === 1) return <CodeFrame wrap html={snippets[files[0]!].html} title={snippets[files[0]!].title} />;
  return (
    <TabsPrimitive.Root defaultValue={files[0]} asChild>
      <Frame>
        <FileBar>
          <FileList aria-label="Files">
            {files.map((file) => (
              <FileTab key={file} value={file}>
                {snippets[file].title.split("/").pop()}
              </FileTab>
            ))}
          </FileList>
          <CopyButton getText={() => body.current?.querySelector("[data-state=active] pre")?.textContent ?? ""} />
        </FileBar>
        <div ref={body}>
          {files.map((file) => (
            <TabsPrimitive.Content key={file} value={file}>
              <Body data-slot="code-body" data-wrap>
                <div dangerouslySetInnerHTML={{ __html: snippets[file].html }} />
              </Body>
            </TabsPrimitive.Content>
          ))}
        </div>
      </Frame>
    </TabsPrimitive.Root>
  );
}

export interface SnippetTab {
  id: string;
  label: ReactNode;
  badge?: string;
  files?: SnippetName[];
  content?: ReactNode;
}

/** Pill tabs above the code, for picking between alternatives (frameworks, platforms, code or preview). */
export function SnippetTabs({
  tabs,
  snippets,
  label,
  center,
}: {
  tabs: SnippetTab[];
  snippets: HighlightedSnippets;
  label: string;
  center?: boolean;
}) {
  return (
    <Tabs defaultValue={tabs[0]!.id}>
      <TabRow data-center={center || undefined}>
        <ScrollableList aria-label={label}>
          {tabs.map((tab) => (
            <TabsTrigger key={tab.id} value={tab.id}>
              {tab.label}
              {tab.badge && <SoonBadge variant="secondary">{tab.badge}</SoonBadge>}
            </TabsTrigger>
          ))}
        </ScrollableList>
      </TabRow>
      {tabs.map((tab) => (
        <TabsContent key={tab.id} value={tab.id}>
          {tab.files && <CodeFiles files={tab.files} snippets={snippets} />}
          {tab.content}
        </TabsContent>
      ))}
    </Tabs>
  );
}

export interface CodeTab {
  id: string;
  label: ReactNode;
  description?: ReactNode;
  badge?: string;
  files?: SnippetName[];
  content?: ReactNode;
}

/** Vertical tabs with a short explanation on the left, the selected tab's code on the right (stacked on phones). */
export function CodeTabs({ tabs, snippets, label }: { tabs: CodeTab[]; snippets: HighlightedSnippets; label: string }) {
  return (
    <Root defaultValue={tabs[0]!.id} orientation="vertical">
      <List aria-label={label}>
        {tabs.map((tab) => (
          <Trigger key={tab.id} value={tab.id}>
            <TriggerTitle>
              {tab.label}
              {tab.badge && <SoonBadge variant="secondary">{tab.badge}</SoonBadge>}
            </TriggerTitle>
            {tab.description && <TriggerText>{tab.description}</TriggerText>}
          </Trigger>
        ))}
      </List>
      {tabs.map((tab) => (
        <Panel key={tab.id} value={tab.id}>
          {tab.files && <CodeFiles files={tab.files} snippets={snippets} />}
          {tab.content}
        </Panel>
      ))}
    </Root>
  );
}

const FileBar = styled.div`
  ${theme.flex.alignCenter.justifyBetween.gap("inline")}
  min-height: ${theme.size(10)};
  padding-right: ${theme.size(1.5)};
  border-bottom: 1px solid ${theme.color.border};
`;

const FileList = styled(TabsPrimitive.List)`
  ${theme.flex}
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
`;

const FileTab = styled(TabsPrimitive.Trigger)`
  position: relative;
  flex-shrink: 0;
  padding: ${theme.size(2.5)} ${theme.size(4)};
  ${theme.type.caption.mono.secondary}
  cursor: pointer;
  ${theme.motion.transition("colors")}
  ${theme.state.focusRing}
  ${theme.state.hover(theme.color.text.asColor)}

  &[data-state="active"] {
    ${theme.color.text.asColor}
  }
  &[data-state="active"]::after {
    content: "";
    position: absolute;
    inset: auto ${theme.size(3)} -1px;
    height: 2px;
    border-radius: 2px;
    ${theme.color.brand.asBg}
  }
`;

const TabRow = styled.div`
  ${theme.flex}
  margin-bottom: ${theme.gap.related};
  max-width: 100%;

  &[data-center] {
    justify-content: center;
  }
`;

const ScrollableList = styled(TabsList)`
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
`;

const SoonBadge = styled(Badge)`
  ${theme.type.caption}
  margin-left: ${theme.size(1)};
`;

const Root = styled(TabsPrimitive.Root)`
  ${theme.grid.gap("related")}

  ${theme.media.lg} {
    ${theme.grid.columns("minmax(0, 0.6fr) minmax(0, 1.4fr)").alignStart}
  }
`;

const List = styled(TabsPrimitive.List)`
  ${theme.flex.column.gap("tight")}
`;

const Trigger = styled(TabsPrimitive.Trigger)`
  ${theme.flex.column.gap("tight")}
  padding: ${theme.size(3)} ${theme.size(4)};
  border: 1px solid transparent;
  border-radius: ${theme.radius.lg};
  text-align: left;
  cursor: pointer;
  ${theme.motion.transition("colors")}
  ${theme.state.focusRing}
  ${theme.state.hover(theme.color.sunken.alpha(60).asBg)}

  &[data-state="active"] {
    border-color: ${theme.color.border};
    ${theme.color.canvas.asBg}
    ${theme.elevation.raised}
  }
`;

const TriggerTitle = styled.span`
  ${theme.flex.wrap.alignCenter.gap("inline")}
  ${theme.type.body.medium}

  [data-state="inactive"] > & {
    ${theme.color.textSecondary.asColor}
  }
`;

const TriggerText = styled.span`
  ${theme.type.body.secondary.pretty}
`;

const Panel = styled(TabsPrimitive.Content)`
  ${theme.flex.column.gap("related")}
  min-width: 0;
  outline: none;
`;
