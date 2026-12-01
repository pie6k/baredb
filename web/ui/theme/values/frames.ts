import type { RadiusName, TypeStep } from "./scales";

/** A frame's measurements in units (`UNIT`), its radius step, and the type step its text takes. */
export interface FrameSpec {
  height?: number;
  paddingX?: number;
  paddingXWithIcon?: number;
  paddingY?: number;
  gap?: number;
  iconSize?: number;
  radius: RadiusName;
  text?: TypeStep;
}

/**
 * Buttons, toggles, tabs and other pressable controls, by size. One step means one height everywhere: a `md` button,
 * a `md` toggle and a `md` field line up in a toolbar.
 */
export const CONTROL_FRAMES = {
  xs: { height: 6, paddingX: 2, paddingXWithIcon: 1.5, gap: 1, iconSize: 3, radius: "md", text: "xs" },
  sm: { height: 8, paddingX: 3, paddingXWithIcon: 2.5, gap: 1.5, iconSize: 4, radius: "md", text: "sm" },
  md: { height: 9, paddingX: 4, paddingXWithIcon: 3, paddingY: 2, gap: 2, iconSize: 4, radius: "md", text: "sm" },
  lg: { height: 10, paddingX: 6, paddingXWithIcon: 4, gap: 2, iconSize: 4, radius: "md", text: "sm" },
  /** The one big action of a page, such as sending the files. */
  xl: { height: 12, paddingX: 8, paddingXWithIcon: 6, gap: 2, iconSize: 5, radius: "md", text: "base" },
} as const satisfies Record<string, FrameSpec>;

/** Inputs, select triggers and other boxes that hold a value. Heights match the control of the same step. */
export const FIELD_FRAMES = {
  sm: { height: 8, paddingX: 3, paddingY: 1, gap: 2, iconSize: 4, radius: "md" },
  md: { height: 9, paddingX: 3, paddingY: 1, gap: 2, iconSize: 4, radius: "md" },
  lg: { height: 10, paddingX: 3, paddingY: 1, gap: 2, iconSize: 4, radius: "md" },
} as const satisfies Record<string, FrameSpec>;

/** Rows in menus, command palettes and selects: as tall as their text, padded evenly. */
export const ITEM_FRAMES = {
  md: { paddingX: 2, paddingY: 1.5, gap: 2, iconSize: 4, radius: "sm", text: "sm" },
} as const satisfies Record<string, FrameSpec>;

/** Small labels: badges, counts, statuses. */
export const BADGE_FRAMES = {
  md: { paddingX: 2, paddingY: 0.5, gap: 1, iconSize: 3, radius: "md", text: "xs" },
} as const satisfies Record<string, FrameSpec>;

export const FRAMES = {
  control: CONTROL_FRAMES,
  field: FIELD_FRAMES,
  item: ITEM_FRAMES,
  badge: BADGE_FRAMES,
} as const;

export type FrameFamily = keyof typeof FRAMES;
