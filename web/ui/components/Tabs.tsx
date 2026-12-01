"use client";

import { Tabs as TabsPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import styled from "styled-components";
import { theme } from "../theme";

export type TabsListVariant = "default" | "line";

export function Tabs({ orientation = "horizontal", ...props }: ComponentProps<typeof TabsPrimitive.Root>) {
  return <StyledTabs data-slot="tabs" data-orientation={orientation} orientation={orientation} {...props} />;
}

export interface TabsListProps extends ComponentProps<typeof TabsPrimitive.List> {
  variant?: TabsListVariant;
}

export function TabsList({ variant = "default", ...props }: TabsListProps) {
  return <StyledList data-slot="tabs-list" data-variant={variant} {...props} />;
}

export function TabsTrigger(props: ComponentProps<typeof TabsPrimitive.Trigger>) {
  return <StyledTrigger data-slot="tabs-trigger" {...props} />;
}

export function TabsContent(props: ComponentProps<typeof TabsPrimitive.Content>) {
  return <StyledContent data-slot="tabs-content" {...props} />;
}

/* Descendant, not child, selectors: like Tailwind groups, they reach a list nested inside a toolbar. */
const HORIZONTAL_TABS = `[data-slot="tabs"][data-orientation="horizontal"]`;
const VERTICAL_TABS = `[data-slot="tabs"][data-orientation="vertical"]`;
const DEFAULT_LIST = `[data-slot="tabs-list"][data-variant="default"]`;
const LINE_LIST = `[data-slot="tabs-list"][data-variant="line"]`;

const StyledTabs = styled(TabsPrimitive.Root)`
  ${theme.flex.gap("inline")}

  &[data-orientation="horizontal"] {
    flex-direction: column;
  }
`;

const StyledList = styled(TabsPrimitive.List)`
  ${theme.flex.inline.center}
  width: fit-content;
  border-radius: ${theme.radius.lg};
  padding: 3px;
  ${theme.color.textSecondary.asColor}

  ${HORIZONTAL_TABS} & {
    height: ${theme.size(9)};
  }
  ${VERTICAL_TABS} & {
    height: fit-content;
    flex-direction: column;
  }
  &[data-variant="line"] {
    border-radius: 0;
    gap: ${theme.gap.tight};
    background-color: transparent;
  }
  &[data-variant="default"] {
    ${theme.color.sunken.asBg}
  }
`;

const StyledTrigger = styled(TabsPrimitive.Trigger)`
  position: relative;
  ${theme.control.md.layout.radius.icon.text}
  ${theme.control.sm.gap}
  height: calc(100% - 1px);
  flex: 1;
  border-width: 1px;
  border-color: transparent;
  padding: ${theme.size(1)} ${theme.size(2)};
  ${theme.color.tabText.asColor}
  ${theme.motion.transition("all")}

  ${VERTICAL_TABS} & {
    width: 100%;
    justify-content: flex-start;
  }
  ${theme.state.hover(theme.color.text.asColor)}
  ${theme.state.focusRing}
  &:focus-visible {
    outline: 1px solid ${theme.color.focus};
  }
  ${theme.state.disabled}
  & svg {
    pointer-events: none;
    flex-shrink: 0;
  }

  /* The focus border wins over the selected tab's edge. */
  &[data-state="active"] {
    ${theme.color.tabSelected.asBg}
    ${theme.color.text.asColor}
  }
  &[data-state="active"]:not(:focus-visible) {
    ${theme.color.tabSelectedBorder.asBorder}
  }
  ${DEFAULT_LIST} &[data-state="active"] {
    ${theme.elevation.raised}
  }
  ${LINE_LIST} & {
    background-color: transparent;
  }
  ${LINE_LIST} &[data-state="active"] {
    ${theme.elevation.none}
    background-color: transparent;
  }
  ${LINE_LIST} &[data-state="active"]:not(:focus-visible) {
    border-color: transparent;
  }

  /* The underline of the line variant, hidden unless active. */
  &::after {
    content: "";
    position: absolute;
    ${theme.color.text.asBg}
    opacity: 0;
    ${theme.motion.transition("opacity")}
  }
  ${HORIZONTAL_TABS} &::after {
    inset-inline: 0;
    bottom: ${theme.size(-1.25)};
    height: ${theme.size(0.5)};
  }
  ${VERTICAL_TABS} &::after {
    inset-block: 0;
    right: ${theme.size(-1)};
    width: ${theme.size(0.5)};
  }
  ${LINE_LIST} &[data-state="active"]::after {
    opacity: 1;
  }
`;

const StyledContent = styled(TabsPrimitive.Content)`
  flex: 1;
  outline-style: none;
`;
