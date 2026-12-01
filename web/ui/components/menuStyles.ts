import { css } from "styled-components";
import { theme } from "../theme";

/**
 * Styles shadcn repeats across its menus (dropdown, context menu, menubar, select): the floating panel, the items and
 * their icons. Each component composes these in the order its class string lists them.
 */

/** `bg-popover text-popover-foreground border rounded-md p-1`, sized to Radix's available height. */
export function menuPanelStyles(radixPrefix: string) {
  return css`
    z-index: ${theme.z.overlay};
    min-width: ${theme.size(32)};
    transform-origin: var(--radix-${radixPrefix}-content-transform-origin);
    overflow-x: hidden;
    overflow-y: auto;
    ${theme.surface.overlay}
    ${theme.motion.popper}
  `;
}

/** `[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4`. */
export const itemIconStyles = css`
  & svg {
    pointer-events: none;
    flex-shrink: 0;
  }
  ${theme.icon.size(theme.size(4))}
`;

/** `[&_svg:not([class*='text-'])]:text-muted-foreground`. */
export const mutedItemIconStyles = theme.icon.color(theme.color.textSecondary);

/** A menu row, highlighted while focused (Radix focuses the item under the pointer). */
export const menuItemStyles = css`
  position: relative;
  ${theme.item.md.layout.gap.radius.paddingY.text}
  cursor: default;
  ${theme.effects.outlineHidden}
  user-select: none;

  &:focus {
    ${theme.color.highlight.asSurface}
  }
`;

export const disabledItemStyles = css`
  &[data-disabled] {
    pointer-events: none;
    opacity: 0.5;
  }
`;

/** The absolutely placed check or dot of checkbox and radio items. */
export const itemIndicatorStyles = css`
  position: absolute;
  ${theme.flex.center}
  width: ${theme.size(3.5)};
  height: ${theme.size(3.5)};
`;

/** `-mx-1 my-1 h-px bg-border`. */
export const menuSeparatorStyles = css`
  margin-inline: calc(-1 * ${theme.inset.menu});
  margin-block: ${theme.gap.tight};
  height: 1px;
  ${theme.color.border.asBg}
`;

/** `ml-auto text-xs tracking-widest text-muted-foreground`, the keyboard shortcut at the end of an item. */
export const menuShortcutStyles = css`
  margin-left: auto;
  ${theme.type.caption.secondary.tracking("wider")}
`;

/** `focus:bg-destructive/10 focus:text-destructive`, the destructive item variant. */
export const destructiveItemStyles = css`
  ${theme.color.danger.asColor}
  &:focus {
    ${theme.color.dangerHighlight.asBg}
    ${theme.color.danger.asColor}
  }
  & > svg {
    color: ${theme.color.danger} !important;
  }
`;
