"use client";

import type { ComponentProps } from "react";
import styled, { css, type RuleSet } from "styled-components";
import { theme } from "../theme";

export type AlertVariant = "default" | "destructive";

export interface AlertProps extends ComponentProps<"div"> {
  variant?: AlertVariant;
}

export function Alert({ variant = "default", ...props }: AlertProps) {
  return <StyledAlert data-slot="alert" role="alert" $variant={variant} {...props} />;
}

export function AlertTitle(props: ComponentProps<"div">) {
  return <StyledAlertTitle data-slot="alert-title" {...props} />;
}

export function AlertDescription(props: ComponentProps<"div">) {
  return <StyledAlertDescription data-slot="alert-description" {...props} />;
}

const variantStyles: Record<AlertVariant, RuleSet> = {
  default: css`
    ${theme.color.raised.asSurface}
  `,
  destructive: css`
    ${theme.color.raised.asBg}
    ${theme.color.danger.asColor}
    & > [data-slot="alert-description"] {
      ${theme.color.danger.alpha(90).asColor}
    }
    & > svg {
      color: currentcolor;
    }
  `,
};

const StyledAlert = styled.div<{ $variant: AlertVariant }>`
  position: relative;
  ${theme.grid.columns("0 1fr").alignStart}
  width: 100%;
  row-gap: ${theme.size(0.5)};
  border-radius: ${theme.radius.lg};
  border-width: 1px;
  padding: ${theme.size(3)} ${theme.size(4)};
  ${theme.type.body}

  &:has(> svg) {
    grid-template-columns: ${theme.size(4)} 1fr;
    column-gap: ${theme.gap.related};
  }
  & > svg {
    width: ${theme.size(4)};
    height: ${theme.size(4)};
    translate: 0 ${theme.size(0.5)};
    color: currentcolor;
  }

  ${({ $variant }) => variantStyles[$variant]}
`;

const StyledAlertTitle = styled.div`
  grid-column-start: 2;
  overflow: hidden;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
  min-height: ${theme.size(4)};
  ${theme.type.body.medium.tracking("tight")}
`;

const StyledAlertDescription = styled.div`
  grid-column-start: 2;
  ${theme.grid.gap("tight")}
  justify-items: start;
  ${theme.type.body.secondary}

  & p {
    ${theme.type.body.leading("relaxed")}
  }
`;
