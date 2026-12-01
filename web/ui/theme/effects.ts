import { css, type RuleSet } from "styled-components";

/**
 * Shadows and focus rings share one `box-shadow`, composed from non-inherited layers (registered by `GlobalStyles`),
 * so a focus ring added over a raised control keeps its shadow. Each helper sets its layer and re-emits the whole.
 */
export const BOX_SHADOW_LAYERS = [
  "--cdb-inset-shadow",
  "--cdb-inset-ring-shadow",
  "--cdb-ring-offset-shadow",
  "--cdb-ring-shadow",
  "--cdb-shadow",
];

const composedBoxShadow = `box-shadow: ${BOX_SHADOW_LAYERS.map((layer) => `var(${layer})`).join(", ")};`;

/** Sets the shadow layer. `none` clears it, leaving rings alone. */
export function shadowLayer(value: string) {
  return `
    --cdb-shadow: ${value};
    ${composedBoxShadow}
  `;
}

/** A solid outer ring drawn as a spread shadow. Width and color are separate, as states set them separately. */
export function ringWidth(width: string) {
  return `
    --cdb-ring-shadow: 0 0 0 calc(${width} + var(--cdb-ring-offset-width)) var(--cdb-ring-color, currentcolor);
    ${composedBoxShadow}
  `;
}

export function ringColor(color: string) {
  return `
    --cdb-ring-color: ${color};
  `;
}

/** A gap between the element and its ring, filled with `color`. */
export function ringOffset(width: string, color: string) {
  return `
    --cdb-ring-offset-width: ${width};
    --cdb-ring-offset-shadow: 0 0 0 ${width} ${color};
    ${composedBoxShadow}
  `;
}

/** An inset ring, as Tailwind's `inset-ring`. */
export function insetRing(width: string, color: string) {
  return `
    --cdb-inset-ring-shadow: inset 0 0 0 ${width} ${color};
    ${composedBoxShadow}
  `;
}

/** No outline, except in forced-colors mode, where it stays visible for accessibility. */
export const outlineHidden = `
  outline-style: none;
  @media (forced-colors: active) {
    outline: 2px solid transparent;
    outline-offset: 2px;
  }
`;

/** Hidden visually and from layout, still read by assistive tech. */
export const srOnly = `
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border-width: 0;
`;

/** Styles for where the primary pointer can hover, as Tailwind's `hover:`; touch screens never get stuck hovered. */
export function hover(styles: RuleSet | string) {
  return css`
    @media (hover: hover) {
      &:hover {
        ${styles}
      }
    }
  `;
}
