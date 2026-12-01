import { css, keyframes } from "styled-components";
import type { DURATIONS_MS, EASINGS } from "./values/scales";
import { vars } from "./variables";

/**
 * tw-animate-css, which shadcn animates overlays with: `animate-in` plays `enter` from the `--cdb-enter-*` values to the
 * element's own styles, `animate-out` plays `exit` towards the `--cdb-exit-*` values. The values are set separately
 * (`fade-in-0`, `zoom-in-95`, `slide-in-from-top-2`), so they combine like the utilities do.
 */
const enter = keyframes`
  from {
    opacity: var(--cdb-enter-opacity, 1);
    transform: translate3d(var(--cdb-enter-translate-x, 0), var(--cdb-enter-translate-y, 0), 0)
      scale3d(var(--cdb-enter-scale, 1), var(--cdb-enter-scale, 1), var(--cdb-enter-scale, 1));
  }
`;

const exit = keyframes`
  to {
    opacity: var(--cdb-exit-opacity, 1);
    transform: translate3d(var(--cdb-exit-translate-x, 0), var(--cdb-exit-translate-y, 0), 0)
      scale3d(var(--cdb-exit-scale, 1), var(--cdb-exit-scale, 1), var(--cdb-exit-scale, 1));
  }
`;

export interface AnimationTiming {
  /** tw-animate's default is `fast`. */
  duration?: keyof typeof DURATIONS_MS;
  /** tw-animate's default is `ease`. */
  easing?: keyof typeof EASINGS;
}

export function animateIn({ duration = "fast", easing = "ease" }: AnimationTiming = {}) {
  return css`
    animation: ${enter} ${vars.duration(duration)} ${vars.easing(easing)};
  `;
}

export function animateOut({ duration = "fast", easing = "ease" }: AnimationTiming = {}) {
  return css`
    animation: ${exit} ${vars.duration(duration)} ${vars.easing(easing)};
  `;
}

export interface MotionValues {
  /** `fade-in-0` is `opacity: 0`. */
  opacity?: number;
  /** `zoom-in-95` is `scale: 0.95`. */
  scale?: number;
  translateX?: string;
  translateY?: string;
}

function motionVariables(phase: "enter" | "exit", { opacity, scale, translateX, translateY }: MotionValues) {
  return css`
    ${opacity !== undefined && `--cdb-${phase}-opacity: ${opacity};`}
    ${scale !== undefined && `--cdb-${phase}-scale: ${scale};`}
    ${translateX !== undefined && `--cdb-${phase}-translate-x: ${translateX};`}
    ${translateY !== undefined && `--cdb-${phase}-translate-y: ${translateY};`}
  `;
}

export function enterFrom(values: MotionValues) {
  return motionVariables("enter", values);
}

export function exitTo(values: MotionValues) {
  return motionVariables("exit", values);
}

/**
 * The open/close motion every shadcn popper shares (popover, menus, select, tooltip): fade and zoom from 95%, sliding
 * in 0.5rem from the side of the trigger.
 */
export const popperMotion = css`
  &[data-side="bottom"] {
    ${enterFrom({ translateY: `calc(${vars.unit} * -2)` })}
  }
  &[data-side="left"] {
    ${enterFrom({ translateX: `calc(${vars.unit} * 2)` })}
  }
  &[data-side="right"] {
    ${enterFrom({ translateX: `calc(${vars.unit} * -2)` })}
  }
  &[data-side="top"] {
    ${enterFrom({ translateY: `calc(${vars.unit} * 2)` })}
  }
  &[data-state="closed"] {
    ${animateOut()}
    ${exitTo({ opacity: 0, scale: 0.95 })}
  }
  &[data-state="open"],
  &[data-state="delayed-open"],
  &[data-state="instant-open"] {
    ${animateIn()}
    ${enterFrom({ opacity: 0, scale: 0.95 })}
  }
`;

const spinFrames = keyframes`
  to {
    transform: rotate(360deg);
  }
`;

const pulseFrames = keyframes`
  50% {
    opacity: 0.5;
  }
`;

/** Turns forever: loading spinners. */
export const spin = css`
  animation: ${spinFrames} ${vars.duration("slowest")} ${vars.easing("linear")} infinite;
`;

/** Breathes forever: loading placeholders. */
export const pulse = css`
  animation: ${pulseFrames} ${vars.duration("pulse")} ${vars.easing("pulse")} infinite;
`;
