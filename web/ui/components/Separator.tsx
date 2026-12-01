"use client";

import { Separator as SeparatorPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import styled from "styled-components";
import { theme } from "../theme";

export function Separator({
  orientation = "horizontal",
  decorative = true,
  ...props
}: ComponentProps<typeof SeparatorPrimitive.Root>) {
  return <StyledSeparator data-slot="separator" decorative={decorative} orientation={orientation} {...props} />;
}

const StyledSeparator = styled(SeparatorPrimitive.Root)`
  flex-shrink: 0;
  ${theme.color.border.asBg}

  &[data-orientation="horizontal"] {
    height: 1px;
    width: 100%;
  }
  &[data-orientation="vertical"] {
    height: 100%;
    width: 1px;
  }
`;
