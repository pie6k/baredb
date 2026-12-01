"use client";

import { Slot } from "radix-ui";
import type { ComponentProps } from "react";
import styled, { css } from "styled-components";
import { theme } from "../theme";

export type ButtonVariant = "default" | "destructive" | "outline" | "secondary" | "ghost" | "link";
export type ButtonSize = "default" | "xs" | "sm" | "lg" | "xl" | "icon" | "icon-xs" | "icon-sm" | "icon-lg";

export interface ButtonStyleOptions {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export interface ButtonProps extends ComponentProps<"button">, ButtonStyleOptions {
  asChild?: boolean;
}

export function Button({ variant = "default", size = "default", asChild = false, ...props }: ButtonProps) {
  return (
    <StyledButton
      as={asChild ? Slot.Root : "button"}
      data-slot="button"
      data-variant={variant}
      data-size={size}
      $variant={variant}
      $size={size}
      {...props}
    />
  );
}

const variantStyles: Record<ButtonVariant, ReturnType<typeof css>> = {
  default: css`
    ${theme.color.accent.interactive.asSurface}
  `,
  destructive: css`
    ${theme.color.dangerFill.interactive.asSurface}
    &:focus-visible {
      ${theme.effects.ringColor(theme.color.focusRingDanger)}
    }
  `,
  outline: css`
    border-width: 1px;
    ${theme.color.borderControl.asBorder}
    ${theme.color.outline.interactive.asBg}
    ${theme.elevation.control}
    ${theme.state.hover(theme.color.onHighlight.asColor)}
  `,
  secondary: css`
    ${theme.color.neutral.interactive.asSurface}
  `,
  ghost: css`
    ${theme.color.ghost.interactive.asBg}
    ${theme.state.hover(theme.color.onHighlight.asColor)}
  `,
  link: css`
    color: ${theme.color.accent};
    text-underline-offset: ${theme.size(1)};
    ${theme.state.hover("text-decoration-line: underline;")}
  `,
};

/** shadcn's sizes, by name, on the theme's control frames; `xl` is an extra step, for a page's one big action. */
const sizeStyles: Record<ButtonSize, string> = {
  default: `${theme.control.md}`,
  xs: `${theme.control.xs}`,
  sm: `${theme.control.sm}`,
  lg: `${theme.control.lg}`,
  xl: `${theme.control.xl}`,
  icon: `${theme.control.md.square}`,
  "icon-xs": `${theme.control.xs.square}`,
  "icon-sm": `${theme.control.sm.square}`,
  "icon-lg": `${theme.control.lg.square}`,
};

/**
 * shadcn's `buttonVariants()`: button styles for elements that aren't a `Button` (links, Radix triggers). Variant and
 * size come last so they override the base, as later classes do through shadcn's `cn()`.
 */
export function buttonStyles({ variant = "default", size = "default" }: ButtonStyleOptions = {}) {
  return css`
    flex-shrink: 0;
    ${theme.motion.transition("all")}
    outline-style: none;

    & svg {
      pointer-events: none;
      flex-shrink: 0;
    }

    ${theme.state.focusRing}
    ${theme.state.disabled}
    ${theme.state.invalid}

    ${sizeStyles[size]}
    ${variantStyles[variant]}
  `;
}

const StyledButton = styled.button<{ $variant: ButtonVariant; $size: ButtonSize }>`
  ${({ $variant, $size }) => buttonStyles({ variant: $variant, size: $size })}
`;
