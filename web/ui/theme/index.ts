import { css } from "styled-components";
import { color, FlexComposer, frame, GridComposer, withAlpha, type ColorComposer, type Styles } from "../stylings";
import { hover, insetRing, outlineHidden, ringColor, ringOffset, ringWidth, shadowLayer, srOnly } from "./effects";
import { animateIn, animateOut, enterFrom, exitTo, popperMotion, pulse, spin } from "./motion";
import { SurfaceComposer } from "./SurfaceComposer";
import { TextComposer } from "./TextComposer";
import { COLOR_ROLES, SCHEME_EFFECTS, STATE_DERIVATION, type ColorRole } from "./values/colors";
import { FRAMES, type FrameSpec } from "./values/frames";
import {
  BREAKPOINTS,
  CONTAINER_WIDTHS,
  DURATIONS_MS,
  EASINGS,
  GAP_UNITS,
  INSET_UNITS,
  RADII,
  SHADOWS,
  Z_INDICES,
  type GapName,
} from "./values/scales";
import { vars } from "./variables";

function mapValues<K extends string, V, R>(record: Record<K, V>, map: (value: V, key: K) => R): Record<K, R> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value as V, key as K)])) as Record<
    K,
    R
  >;
}

/* Colors */

const derivation = { toward: vars.color("canvas"), ...STATE_DERIVATION };

/** Roles that are fills with a readable foreground; `interactive` derives their hover and active states. */
const FILLS: Partial<Record<ColorRole, ColorRole>> = {
  accent: "onAccent",
  neutral: "onNeutral",
  dangerFill: "onDanger",
  brand: "onBrand",
  sidebarAccent: "sidebarOnAccent",
};

/** Roles that pair with a foreground but keep a fixed state (highlights are themselves a hover state). */
const PAIRS: Partial<Record<ColorRole, ColorRole>> = {
  canvas: "text",
  raised: "text",
  overlay: "text",
  code: "text",
  sunken: "textSecondary",
  highlight: "onHighlight",
  sidebar: "sidebarText",
  sidebarHighlight: "sidebarOnHighlight",
};

/** Roles at rest whose hover is a role of its own. */
const EXPLICIT_HOVERS: Partial<Record<ColorRole, ColorRole>> = {
  outline: "outlineHover",
};

const roleColors = mapValues(COLOR_ROLES, (_value, role) => {
  const fillOn = FILLS[role];
  const pairOn = PAIRS[role];
  const explicitHover = EXPLICIT_HOVERS[role];
  return color({
    value: vars.color(role),
    on: fillOn || pairOn ? vars.color((fillOn ?? pairOn)!) : undefined,
    hover: explicitHover ? vars.color(explicitHover) : undefined,
    derivation: fillOn ? derivation : undefined,
  });
});

const colors = {
  ...roleColors,
  /** Transparent at rest; a ghost control's hover fill. */
  ghost: color({ value: "transparent", hover: vars.color("ghostHover") }),
  /** For the rare spot that needs a translucent role directly. Prefer a role. */
  withAlpha,
};

/* Type */

const tones = {
  primary: vars.color("text"),
  secondary: vars.color("textSecondary"),
  danger: vars.color("danger"),
  accent: vars.color("accent"),
  onAccent: vars.color("onAccent"),
  inherit: "inherit",
};

function text(step: Parameters<typeof vars.textSize>[0], weight: number) {
  return new TextComposer([], {
    size: vars.textSize(step),
    lineHeight: vars.textLineHeight(step),
    weight,
    tones,
  }) as Styles<TextComposer>;
}

/** Text styles, by role. Pick by what the text is; weights and tones refine (`theme.type.body.medium.secondary`). */
const type = {
  /** Metadata, hints, counts. 12px. */
  caption: text("xs", 400),
  /** The default for UI text. 14px. */
  body: text("sm", 400),
  /** Reading copy: docs prose, marketing paragraphs. 16px. */
  bodyLarge: text("base", 400),
  /** Form labels. 14px medium, tight. */
  label: text("sm", 500).leading("none"),
  /** Text inside buttons, tabs and toggles. 14px medium. */
  control: text("sm", 500),
  /** Card and panel titles. 16px semibold. */
  heading: text("base", 600),
  /** Dialog titles and section headings. 18px semibold. */
  title: text("lg", 600),
  /** The heading of a docs page. 24px semibold. */
  pageTitle: text("2xl", 600),
  /** Marketing intro lines under a headline. 20px. */
  lead: text("xl", 400).leading("relaxed"),
  /** Marketing section headlines. 36px semibold. */
  display: text("4xl", 600).tracking("tighter"),
  /** Marketing headlines that close or open a page. 44px semibold. */
  headline: text("5xl", 600).tracking("tighter"),
  /** The landing page's hero line, scaling with the viewport. */
  hero: text("6xl", 650).tracking("tightest"),
  /** A small uppercase label above a group. */
  eyebrow: text("xs", 500).uppercase.tracking("wide"),
  /** Inputs: 16px on small screens, so iOS doesn't zoom into a focused field, 14px from `md` up. */
  field: text("base", 400).from("md", "sm"),
  /** Code, keys, ids. */
  code: text("sm", 400).mono,
};

/* Layout */

const gaps = mapValues(GAP_UNITS, (_count, name) => vars.gap(name));

const flex = new FlexComposer<GapName>([], { gaps }) as Styles<FlexComposer<GapName>>;
const grid = new GridComposer<GapName>([], { gaps }) as Styles<GridComposer<GapName>>;

const media = {
  sm: `@media (width >= ${BREAKPOINTS.sm})`,
  md: `@media (width >= ${BREAKPOINTS.md})`,
  lg: `@media (width >= ${BREAKPOINTS.lg})`,
  xl: `@media (width >= ${BREAKPOINTS.xl})`,
  belowSm: `@media (width < ${BREAKPOINTS.sm})`,
  belowMd: `@media (width < ${BREAKPOINTS.md})`,
  belowLg: `@media (width < ${BREAKPOINTS.lg})`,
  hover: "@media (hover: hover)",
  reducedMotion: "@media (prefers-reduced-motion: reduce)",
};

/* Frames */

function frameFromSpec(family: string, size: string, spec: FrameSpec, layout: string, weight: number) {
  const value = (property: keyof FrameSpec) =>
    spec[property] === undefined ? undefined : vars.frame(family, size, property);
  return frame({
    height: value("height"),
    paddingX: value("paddingX"),
    paddingXWithIcon: value("paddingXWithIcon"),
    paddingY: value("paddingY"),
    gap: value("gap"),
    iconSize: value("iconSize"),
    radius: vars.radius(spec.radius),
    text: spec.text ? `${text(spec.text, weight)}` : undefined,
    layout,
  });
}

const CONTROL_LAYOUT = "display: inline-flex; align-items: center; justify-content: center; white-space: nowrap;";
const ITEM_LAYOUT = "display: flex; align-items: center;";
const BADGE_LAYOUT =
  "display: inline-flex; align-items: center; justify-content: center; white-space: nowrap; flex-shrink: 0;";

const control = mapValues(FRAMES.control, (spec, size) => frameFromSpec("control", size, spec, CONTROL_LAYOUT, 500));
const field = mapValues(FRAMES.field, (spec, size) => frameFromSpec("field", size, spec, "", 400));
const item = mapValues(FRAMES.item, (spec, size) => frameFromSpec("item", size, spec, ITEM_LAYOUT, 400));
const badge = mapValues(FRAMES.badge, (spec, size) => frameFromSpec("badge", size, spec, BADGE_LAYOUT, 500));

/* Elevation and surfaces */

const elevation = {
  ...mapValues(SHADOWS, (_value, name) => shadowLayer(vars.elevation(name))),
  none: shadowLayer("0 0 #0000"),
};

const insets = {
  ...mapValues(INSET_UNITS, (_count, name) => vars.inset(name)),
  /** Page gutters, growing with the viewport. */
  page: vars.inset("page"),
  /** Above and below a marketing band, growing with the viewport. */
  band: vars.inset("band"),
};

function surface(config: ConstructorParameters<typeof SurfaceComposer>[1]) {
  return new SurfaceComposer([], config) as Styles<SurfaceComposer>;
}

const surfaces = {
  /** Content grouped on a raised card. */
  card: surface({
    fill: vars.color("raised"),
    text: vars.color("text"),
    radius: vars.radius("xl"),
    elevation: `${elevation.raised}`,
    inset: insets.card,
    hasBorder: true,
  }),
  /** A bordered region set into a page or card, without lifting off it. */
  panel: surface({ radius: vars.radius("xl"), inset: insets.panel, hasBorder: true }),
  /** A quiet well: placeholders, previews, read-only values. */
  sunken: surface({ fill: vars.color("sunken"), radius: vars.radius("lg"), inset: insets.panel, hasBorder: false }),
  /** Popovers, menus and other floating surfaces. */
  overlay: surface({
    fill: vars.color("overlay"),
    text: vars.color("text"),
    radius: vars.radius("md"),
    elevation: `${elevation.overlay}`,
    inset: insets.popover,
    hasBorder: true,
  }),
  /** Dialogs and sheets. */
  modal: surface({
    fill: vars.color("canvas"),
    radius: vars.radius("lg"),
    elevation: `${elevation.modal}`,
    inset: insets.dialog,
    hasBorder: true,
  }),
};

/* States */

const state = {
  /** The keyboard focus ring every focusable control shows. */
  focusRing: css`
    &:focus-visible {
      border-color: ${vars.color("focus")};
      ${ringWidth("3px")}
      ${ringColor(vars.color("focusRing"))}
    }
  `,
  /** A control marked `aria-invalid`: danger border and ring. */
  invalid: css`
    &[aria-invalid="true"] {
      border-color: ${vars.color("danger")};
      ${ringColor(vars.color("focusRingDanger"))}
    }
  `,
  disabled: css`
    &:disabled {
      pointer-events: none;
      opacity: 0.5;
    }
  `,
  hover,
  /** Text that reads as plain until pointed at, then underlines. */
  underlineOnHover: css`
    text-underline-offset: calc(${vars.unit} * 1);
    @media (hover: hover) {
      &:hover {
        text-decoration-line: underline;
      }
    }
  `,
};

/* Motion */

const TRANSITION_PROPERTIES = {
  colors:
    "color, background-color, border-color, outline-color, text-decoration-color, fill, stroke, --tw-gradient-from, --tw-gradient-via, --tw-gradient-to",
  all: "all",
  opacity: "opacity",
  transform: "transform, translate, scale, rotate",
  shadow: "box-shadow",
};

const motion = {
  /** Transitions the named group of properties (or a property list) at the given speed. */
  transition(
    properties: keyof typeof TRANSITION_PROPERTIES | (string & {}),
    duration: keyof typeof DURATIONS_MS = "fast",
    easing: keyof typeof EASINGS = "standard",
  ) {
    const list = TRANSITION_PROPERTIES[properties as keyof typeof TRANSITION_PROPERTIES] ?? properties;
    return `transition-property: ${list}; transition-timing-function: ${vars.easing(easing)}; transition-duration: ${vars.duration(duration)};`;
  },
  duration: mapValues(DURATIONS_MS, (_value, name) => vars.duration(name)),
  easing: mapValues(EASINGS, (_value, name) => vars.easing(name)),
  enter: animateIn,
  exit: animateOut,
  enterFrom,
  exitTo,
  /** The open and close motion every popper shares (popover, menus, select, tooltip). */
  popper: popperMotion,
  spin,
  pulse,
};

/** The site's visual language, ported from sharekit. Every style in `web/` is built from these. */
export const theme = {
  color: colors,
  type,
  /** Space between things, by relationship (see `GAP_UNITS`). Use `flex.gap(name)` in layouts. */
  gap: gaps,
  /** Padding inside containers, by container. */
  inset: insets,
  /** Intrinsic sizes on the 4px grid (icon wells, max widths): never padding or gaps. */
  size: (units: number) => `calc(${vars.unit} * ${units})`,
  flex,
  grid,
  control,
  field,
  item,
  badge,
  radius: mapValues(RADII, (_value, name) => vars.radius(name)),
  elevation,
  surface: surfaces,
  state,
  motion,
  media,
  z: Z_INDICES,
  container: CONTAINER_WIDTHS,
  font: { sans: vars.font("sans"), mono: vars.font("mono") },
  /** Values other than colors that differ between light and dark. */
  schemeEffect: mapValues(SCHEME_EFFECTS, (_value, name) => vars.effect(name)),
  icon: {
    /** The size icons inside default to; an icon that sizes itself wins. */
    size: (size: string) => `& :where(svg) { width: ${size}; height: ${size}; }`,
    /** The color icons inside default to; an icon that colors itself wins. */
    color: (color: string) => `& :where(svg) { color: ${color}; }`,
  },
  /** Low-level effects the ported shadcn components compose; features use `state` and `elevation`. */
  effects: { ringWidth, ringColor, ringOffset, insetRing, shadowLayer, outlineHidden },
  srOnly,
};

export type Theme = typeof theme;

export { GlobalStyles } from "./GlobalStyles";
export { COLOR_ROLES, SCHEME_ATTRIBUTE, type ColorRole, type ColorScheme } from "./values/colors";
export type { ColorComposer };
