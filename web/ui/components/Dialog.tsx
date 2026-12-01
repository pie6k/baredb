"use client";

import { XIcon } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import styled from "styled-components";
import { theme } from "../theme";
import { Button } from "./Button";
import { backdropStyles, centeredPanelStyles, closeButtonStyles, descriptionStyles } from "./dialogStyles";

export function Dialog(props: ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

export function DialogTrigger(props: ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

export function DialogPortal(props: ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

export function DialogClose(props: ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

export function DialogOverlay(props: ComponentProps<typeof DialogPrimitive.Overlay>) {
  return <StyledOverlay data-slot="dialog-overlay" {...props} />;
}

export interface DialogContentProps extends ComponentProps<typeof DialogPrimitive.Content> {
  showCloseButton?: boolean;
  /**
   * `wide` (sharekit's own) is for dialogs holding a form or a list: wider from `sm`, blocks spaced as form fields,
   * and scrolling inside the viewport when the content is taller.
   */
  size?: "default" | "wide";
}

export function DialogContent({ children, showCloseButton = true, size = "default", ...props }: DialogContentProps) {
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay />
      <StyledContent data-slot="dialog-content" data-size={size} {...props}>
        {children}
        {showCloseButton && (
          <StyledClose data-slot="dialog-close">
            <XIcon />
            <SrOnly>Close</SrOnly>
          </StyledClose>
        )}
      </StyledContent>
    </DialogPortal>
  );
}

export function DialogHeader(props: ComponentProps<"div">) {
  return <StyledHeader data-slot="dialog-header" {...props} />;
}

export interface DialogFooterProps extends ComponentProps<"div"> {
  showCloseButton?: boolean;
}

export function DialogFooter({ showCloseButton = false, children, ...props }: DialogFooterProps) {
  return (
    <StyledFooter data-slot="dialog-footer" {...props}>
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </StyledFooter>
  );
}

export function DialogTitle(props: ComponentProps<typeof DialogPrimitive.Title>) {
  return <StyledTitle data-slot="dialog-title" {...props} />;
}

export function DialogDescription(props: ComponentProps<typeof DialogPrimitive.Description>) {
  return <StyledDescription data-slot="dialog-description" {...props} />;
}

const StyledOverlay = styled(DialogPrimitive.Overlay)`
  ${backdropStyles}
`;

const StyledContent = styled(DialogPrimitive.Content)`
  ${centeredPanelStyles}
  outline-style: none;

  ${theme.media.sm} {
    max-width: ${theme.size(128)};
  }

  &[data-size="wide"] {
    max-height: calc(100svh - ${theme.size(8)});
    overflow-y: auto;
    gap: ${theme.gap.block};
    ${theme.media.sm} {
      max-width: ${theme.container.narrow};
    }
  }
  /* Grid items grow to their content by default; long values such as link addresses must shrink and ellipsize. */
  &[data-size="wide"] > * {
    min-width: 0;
  }
`;

const StyledClose = styled(DialogPrimitive.Close)`
  ${closeButtonStyles}
  &[data-state="open"] {
    ${theme.color.highlight.asBg}
    ${theme.color.textSecondary.asColor}
  }
  & svg {
    pointer-events: none;
    flex-shrink: 0;
  }
  ${theme.icon.size(theme.size(4))}
`;

const SrOnly = styled.span`
  ${theme.srOnly}
`;

const StyledHeader = styled.div`
  ${theme.flex.column.gap("inline")}
  text-align: center;

  ${theme.media.sm} {
    text-align: left;
  }
`;

const StyledFooter = styled.div`
  display: flex;
  flex-direction: column-reverse;
  gap: ${theme.gap.inline};

  ${theme.media.sm} {
    flex-direction: row;
    justify-content: flex-end;
  }
`;

const StyledTitle = styled(DialogPrimitive.Title)`
  ${theme.type.title.leading("none")}
`;

const StyledDescription = styled(DialogPrimitive.Description)`
  ${descriptionStyles}
`;
