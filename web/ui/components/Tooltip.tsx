"use client";

import { Tooltip as TooltipPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import styled from "styled-components";
import { theme } from "../theme";

export function TooltipProvider({ delayDuration = 0, ...props }: ComponentProps<typeof TooltipPrimitive.Provider>) {
  return <TooltipPrimitive.Provider data-slot="tooltip-provider" delayDuration={delayDuration} {...props} />;
}

export function Tooltip(props: ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

export function TooltipTrigger(props: ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

export function TooltipContent({
  sideOffset = 0,
  children,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <StyledContent data-slot="tooltip-content" sideOffset={sideOffset} {...props}>
        {children}
        <StyledArrow />
      </StyledContent>
    </TooltipPrimitive.Portal>
  );
}

const StyledContent = styled(TooltipPrimitive.Content)`
  z-index: ${theme.z.overlay};
  width: fit-content;
  transform-origin: var(--radix-tooltip-content-transform-origin);
  border-radius: ${theme.radius.md};
  ${theme.color.text.asBg}
  padding: ${theme.size(1.5)} ${theme.size(3)};
  ${theme.type.caption.balance}
  ${theme.color.canvas.asColor}
  ${theme.motion.popper}
`;

const StyledArrow = styled(TooltipPrimitive.Arrow)`
  z-index: ${theme.z.overlay};
  width: ${theme.size(2.5)};
  height: ${theme.size(2.5)};
  translate: 0 calc(-50% - 2px);
  rotate: 45deg;
  border-radius: 2px;
  ${theme.color.text.asBg}
  ${theme.color.text.asFill}
`;
