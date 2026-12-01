/**
 * The measured values of the UI. Everything here is emitted as a CSS variable (`GlobalStyles`), so a theme or a
 * density can retune it without touching components.
 */

/** The step every size is a multiple of: `theme.size(4)` is 1rem. */
export const UNIT = "0.25rem";

/**
 * Space between things, by relationship. Each name says what it separates; pick by that, never by the pixels.
 * The ladder in units: 1, 2, 3, 4, 6, 8, 12.
 */
export const GAP_UNITS = {
  /** Parts of one item stacked: a title and its meta line, a label and its hint. */
  tight: 1,
  /** Things side by side in one line: an icon and its label, an avatar and a name, a row of buttons or chips. */
  inline: 2,
  /** Items of one list or cluster: rows, tiles, options. */
  related: 3,
  /** Groups inside one container: a card's header and body, blocks of a panel. */
  group: 4,
  /** Independent blocks: form fields, cards in a column, the sections of a dialog. */
  block: 6,
  /** Sections of a page, each under its own heading. */
  section: 8,
  /** Regions of a page: marketing bands, the hero and what follows it. */
  region: 12,
} as const;

export type GapName = keyof typeof GAP_UNITS;

/** Padding inside containers, by container. */
export const INSET_UNITS = {
  /** Around the items of a menu or a list in a popover. */
  menu: 1,
  /** Inside small boxes: tiles, bars, compact rows, meters. */
  compact: 2,
  /** Inside a small floating surface: popover, hover card. */
  popover: 4,
  /** Inside a bordered panel set into a page or card. */
  panel: 4,
  /** Inside a card and its header, content and footer. */
  card: 6,
  /** Inside a dialog or sheet. */
  dialog: 6,
} as const;

export type InsetName = keyof typeof INSET_UNITS;

/** Page gutters grow with the viewport. */
export const PAGE_INSET_UNITS = { base: 4, md: 6 } as const;

/** Above and below a marketing band (a full-width section of the landing page), growing with the viewport. */
export const BAND_INSET_UNITS = { base: 14, md: 24 } as const;

/** Each step of the type scale: font size and its line height. */
export const TYPE_STEPS = {
  xs: { size: "0.75rem", lineHeight: "calc(1 / 0.75)" },
  sm: { size: "0.875rem", lineHeight: "calc(1.25 / 0.875)" },
  base: { size: "1rem", lineHeight: "calc(1.5 / 1)" },
  lg: { size: "1.125rem", lineHeight: "calc(1.75 / 1.125)" },
  xl: { size: "1.25rem", lineHeight: "calc(1.75 / 1.25)" },
  "2xl": { size: "1.5rem", lineHeight: "calc(2 / 1.5)" },
  "3xl": { size: "1.875rem", lineHeight: "calc(2.25 / 1.875)" },
  "4xl": { size: "2.25rem", lineHeight: "calc(2.5 / 2.25)" },
  "5xl": { size: "2.75rem", lineHeight: "1.1" },
  "6xl": { size: "clamp(2.5rem, 6vw, 4rem)", lineHeight: "1.02" },
} as const;

export type TypeStep = keyof typeof TYPE_STEPS;

export const FONT_STACKS = {
  sans: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', 'Noto Sans', Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol', 'Noto Color Emoji'",
  mono: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
};

/** The base radius; the other steps derive from it, so one value rounds the whole UI. */
export const BASE_RADIUS = "0.625rem";

export const RADII = {
  xs: "0.125rem",
  sm: "calc(var(--cdb-radius-base) - 4px)",
  md: "calc(var(--cdb-radius-base) - 2px)",
  lg: "var(--cdb-radius-base)",
  xl: "calc(var(--cdb-radius-base) + 4px)",
  full: "calc(infinity * 1px)",
} as const;

export type RadiusName = keyof typeof RADII;

/** Shadows by elevation: how far a surface sits above what's behind it. */
export const SHADOWS = {
  /** Controls that sit on the page: outlined buttons, inputs. */
  control: "0 1px 2px 0 rgb(0 0 0 / 0.05)",
  /** Cards. */
  raised: "0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)",
  /** Popovers, menus, tooltips. */
  overlay: "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)",
  /** Dialogs and sheets. */
  modal: "0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)",
  /** Floating details that must read above busy content: chart tooltips. */
  floating: "0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)",
  /** Hero imagery on marketing pages. */
  showcase: "0 1px 2px rgb(0 0 0 / 0.04), 0 12px 32px -8px rgb(0 0 0 / 0.12), 0 40px 80px -24px rgb(0 0 0 / 0.18)",
} as const;

export type Elevation = keyof typeof SHADOWS;

export const DURATIONS_MS = {
  /** Feedback on a row or item under the pointer. */
  instant: 100,
  /** Color and opacity changes answering a pointer. */
  fast: 150,
  /** Overlays opening and closing. */
  normal: 200,
  /** Panels and sheets moving into place. */
  slow: 300,
  /** Sheets leaving, a beat longer than they took to enter. */
  slower: 500,
  /** Slow color fades, such as a text caret following a scheme change; one turn of a spinner. */
  slowest: 1000,
  /** One blink of a text caret. */
  blink: 1250,
  /** One breath of a loading placeholder. */
  pulse: 2000,
} as const;

export const EASINGS = {
  /** Most transitions. */
  standard: "cubic-bezier(0.4, 0, 0.2, 1)",
  /** Entering. */
  out: "cubic-bezier(0, 0, 0.2, 1)",
  /** Leaving. */
  in: "cubic-bezier(0.4, 0, 1, 1)",
  /** Overlays' own default. */
  ease: "ease",
  /** The CSS keyword, which overlays' own open and close use. */
  easeOut: "ease-out",
  /** Breathing placeholders. */
  pulse: "cubic-bezier(0.4, 0, 0.6, 1)",
  linear: "linear",
} as const;

/** Viewport widths the layout changes at (min-width). */
export const BREAKPOINTS = { sm: "40rem", md: "48rem", lg: "64rem", xl: "80rem" } as const;

/** Stacking order, lowest to highest. */
export const Z_INDICES = {
  /** Lifted above its siblings within one component (an active item, a resize handle). */
  raised: 10,
  /** Headers and bars that stick while content scrolls under them. */
  sticky: 20,
  /** Bars floating over content and sticky headers: a selection's action bar. */
  floating: 40,
  /** Everything Radix portals: popovers, menus, dialogs, sheets, tooltips. */
  overlay: 50,
} as const;

/** Content widths, so pages of a kind line up. */
export const CONTAINER_WIDTHS = {
  /** Short forms on their own: sign-in, onboarding, invites. */
  compact: "24rem",
  /** Dialogs with forms, closing calls to action. */
  narrow: "36rem",
  /** Single-column flows with content to review: the upload page. */
  flow: "44rem",
  /** Reading: legal and help pages. */
  prose: "48rem",
  /** Settings-like pages. */
  medium: "56rem",
  /** Marketing and wide dashboards. */
  page: "72rem",
} as const;
