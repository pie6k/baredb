"use client";

import { Command as CommandPrimitive } from "cmdk";
import { SearchIcon } from "lucide-react";
import type { ComponentProps } from "react";
import styled from "styled-components";
import { theme } from "../theme";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./Dialog";
import { itemIconStyles, menuItemStyles, menuShortcutStyles, mutedItemIconStyles } from "./menuStyles";

export function Command(props: ComponentProps<typeof CommandPrimitive>) {
  return <StyledCommand data-slot="command" {...props} />;
}

export interface CommandDialogProps extends ComponentProps<typeof Dialog> {
  title?: string;
  description?: string;
  className?: string;
  showCloseButton?: boolean;
  /** Off when the caller ranks the items itself. */
  shouldFilter?: boolean;
}

export function CommandDialog({
  title = "Command Palette",
  description = "Search for a command to run...",
  children,
  className,
  showCloseButton = true,
  shouldFilter,
  ...props
}: CommandDialogProps) {
  return (
    <Dialog {...props}>
      <SrOnlyHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </SrOnlyHeader>
      <StyledDialogContent className={className} showCloseButton={showCloseButton}>
        <StyledDialogCommand shouldFilter={shouldFilter}>{children}</StyledDialogCommand>
      </StyledDialogContent>
    </Dialog>
  );
}

export function CommandInput(props: ComponentProps<typeof CommandPrimitive.Input>) {
  return (
    <StyledInputWrapper data-slot="command-input-wrapper">
      <StyledSearchIcon />
      <StyledInput data-slot="command-input" {...props} />
    </StyledInputWrapper>
  );
}

export function CommandList(props: ComponentProps<typeof CommandPrimitive.List>) {
  return <StyledList data-slot="command-list" {...props} />;
}

export function CommandEmpty(props: ComponentProps<typeof CommandPrimitive.Empty>) {
  return <StyledEmpty data-slot="command-empty" {...props} />;
}

export function CommandGroup(props: ComponentProps<typeof CommandPrimitive.Group>) {
  return <StyledGroup data-slot="command-group" {...props} />;
}

export function CommandSeparator(props: ComponentProps<typeof CommandPrimitive.Separator>) {
  return <StyledSeparator data-slot="command-separator" {...props} />;
}

export function CommandItem(props: ComponentProps<typeof CommandPrimitive.Item>) {
  return <StyledItem data-slot="command-item" {...props} />;
}

export function CommandShortcut(props: ComponentProps<"span">) {
  return <StyledShortcut data-slot="command-shortcut" {...props} />;
}

const StyledCommand = styled(CommandPrimitive)`
  ${theme.flex.column}
  height: 100%;
  width: 100%;
  overflow: hidden;
  border-radius: ${theme.radius.md};
  ${theme.color.overlay.asSurface}
`;

const SrOnlyHeader = styled(DialogHeader)`
  ${theme.srOnly}
`;

const StyledDialogContent = styled(DialogContent)`
  && {
    overflow: hidden;
    padding: 0;
  }
`;

/**
 * The roomier palette layout shadcn applies inside `CommandDialog`. Its `[&_[cmdk-item]_svg]:size-5` is left out: the
 * item's own icon size outranks it in shadcn, so palette icons stay at 1rem.
 */
const StyledDialogCommand = styled(Command)`
  & [data-slot="command-input-wrapper"] {
    height: ${theme.size(12)};
  }
  & [cmdk-group-heading] {
    ${theme.item.md.paddingX}
    ${theme.color.textSecondary.asColor}
  }
  & [cmdk-group] {
    ${theme.item.md.paddingX}
  }
  & [cmdk-group]:not([hidden]) ~ [cmdk-group] {
    padding-top: 0;
  }
  & [cmdk-input] {
    height: ${theme.size(12)};
  }
  & [cmdk-item] {
    padding: ${theme.size(3)} ${theme.size(2)};
  }
`;

const StyledInputWrapper = styled.div`
  ${theme.flex.alignCenter.gap("inline")}
  height: ${theme.size(9)};
  border-bottom-width: 1px;
  padding-inline: ${theme.size(3)};
`;

const StyledSearchIcon = styled(SearchIcon)`
  width: ${theme.size(4)};
  height: ${theme.size(4)};
  flex-shrink: 0;
  opacity: 0.5;
`;

const StyledInput = styled(CommandPrimitive.Input)`
  display: flex;
  height: ${theme.size(10)};
  width: 100%;
  border-radius: ${theme.radius.md};
  background-color: transparent;
  padding-block: ${theme.size(3)};
  ${theme.type.body}
  ${theme.effects.outlineHidden}

  &::placeholder {
    ${theme.color.textSecondary.asColor}
  }
  &:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }
`;

const StyledList = styled(CommandPrimitive.List)`
  max-height: ${theme.size(75)};
  scroll-padding-block: ${theme.size(1)};
  overflow-x: hidden;
  overflow-y: auto;
`;

const StyledEmpty = styled(CommandPrimitive.Empty)`
  padding-block: ${theme.size(6)};
  ${theme.type.body.center}
`;

const StyledGroup = styled(CommandPrimitive.Group)`
  overflow: hidden;
  padding: ${theme.inset.menu};
  ${theme.color.text.asColor}

  & [cmdk-group-heading] {
    ${theme.item.md.padding}
    ${theme.type.caption.medium.secondary}
  }
`;

const StyledSeparator = styled(CommandPrimitive.Separator)`
  margin-inline: calc(-1 * ${theme.inset.menu});
  height: 1px;
  ${theme.color.border.asBg}
`;

const StyledItem = styled(CommandPrimitive.Item)`
  ${menuItemStyles}
  ${theme.item.md.paddingX}

  &[data-disabled="true"] {
    pointer-events: none;
    opacity: 0.5;
  }
  &[data-selected="true"] {
    ${theme.color.highlight.asSurface}
  }
  ${itemIconStyles}
  ${mutedItemIconStyles}
`;

const StyledShortcut = styled.span`
  ${menuShortcutStyles}
`;
