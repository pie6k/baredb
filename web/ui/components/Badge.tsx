"use client";

import { Slot } from "radix-ui";
import type { ComponentProps } from "react";
import styled, { css, type RuleSet } from "styled-components";
import { theme } from "../theme";

export type BadgeVariant = "default" | "secondary" | "destructive" | "outline" | "ghost" | "link";

export interface BadgeProps extends ComponentProps<"span"> {
  variant?: BadgeVariant;
  asChild?: boolean;
}

export function Badge({ variant = "default", asChild = false, ...props }: BadgeProps) {
  return (
    <StyledBadge
      as={asChild ? Slot.Root : "span"}
      data-slot="badge"
      data-variant={variant}
      $variant={variant}
      {...props}
    />
  );
}

/** shadcn's `[a&]:hover:`: hover styles only when the badge is rendered as a link. */
function linkHover(styles: RuleSet | string) {
  return css`
    ${theme.media.hover} {
      a&:hover {
        ${styles}
      }
    }
  `;
}

const variantStyles: Record<BadgeVariant, RuleSet> = {
  default: css`
    ${theme.color.accent.asSurface}
    ${linkHover(`background-color: ${theme.color.accent.hoverValue};`)}
  `,
  secondary: css`
    ${theme.color.neutral.asSurface}
    ${linkHover(`background-color: ${theme.color.neutral.hoverValue};`)}
  `,
  destructive: css`
    ${theme.color.dangerFill.asSurface}
    &:focus-visible {
      ${theme.effects.ringColor(theme.color.focusRingDanger)}
    }
    ${linkHover(`background-color: ${theme.color.dangerFill.hoverValue};`)}
  `,
  outline: css`
    ${theme.color.border.asBorder}
    ${theme.color.text.asColor}
    ${linkHover(theme.color.highlight.asSurface)}
  `,
  ghost: linkHover(theme.color.highlight.asSurface),
  link: css`
    ${theme.color.accent.asColor}
    text-underline-offset: ${theme.size(1)};
    ${linkHover("text-decoration-line: underline;")}
  `,
};

const StyledBadge = styled.span<{ $variant: BadgeVariant }>`
  ${theme.badge.md.with({ radius: theme.radius.full })}
  width: fit-content;
  overflow: hidden;
  border-width: 1px;
  border-color: transparent;
  ${theme.motion.transition("color, box-shadow")}

  ${theme.state.focusRing}
  ${theme.state.invalid}
  & > svg {
    pointer-events: none;
  }

  ${({ $variant }) => variantStyles[$variant]}
`;
