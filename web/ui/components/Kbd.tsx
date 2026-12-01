"use client";

import type { ComponentProps } from "react";
import styled from "styled-components";
import { theme } from "../theme";

export function Kbd(props: ComponentProps<"kbd">) {
  return <StyledKbd data-slot="kbd" {...props} />;
}

export function KbdGroup(props: ComponentProps<"kbd">) {
  return <StyledKbdGroup data-slot="kbd-group" {...props} />;
}

const StyledKbd = styled.kbd`
  pointer-events: none;
  ${theme.flex.inline.center.gap("tight")}
  height: ${theme.size(5)};
  width: fit-content;
  min-width: ${theme.size(5)};
  border-radius: ${theme.radius.sm};
  ${theme.color.sunken.asSurface}
  padding-inline: ${theme.size(1)};
  font-family: ${theme.font.sans};
  ${theme.type.caption.medium}
  user-select: none;
  ${theme.icon.size(theme.size(3))}

  [data-slot="tooltip-content"] & {
    ${theme.color.inverseTint.asBg}
    ${theme.color.canvas.asColor}
  }
`;

const StyledKbdGroup = styled.kbd`
  ${theme.flex.inline.alignCenter.gap("tight")}
`;
