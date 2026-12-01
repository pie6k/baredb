import { COLOR_ROLES, SCHEME_EFFECTS, type ColorRole, type ColorScheme } from "./values/colors";
import { FRAMES, type FrameSpec } from "./values/frames";
import {
  BAND_INSET_UNITS,
  BASE_RADIUS,
  DURATIONS_MS,
  EASINGS,
  FONT_STACKS,
  GAP_UNITS,
  INSET_UNITS,
  PAGE_INSET_UNITS,
  RADII,
  SHADOWS,
  TYPE_STEPS,
  UNIT,
} from "./values/scales";

/**
 * The CSS custom properties the theme is made of. Components read them through `theme`, never by name; this module
 * is the one place their names are spelled.
 */

function kebab(name: string) {
  return name
    .replace(/([a-z])([A-Z0-9])/g, "$1-$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
}

function variable(name: string) {
  return `var(--cdb-${name})`;
}

export const vars = {
  unit: variable("unit"),
  color: (role: ColorRole) => variable(`color-${kebab(role)}`),
  /** The custom property behind a role, for overriding it on a subtree. */
  colorProperty: (role: ColorRole) => `--cdb-color-${kebab(role)}`,
  effect: (name: keyof typeof SCHEME_EFFECTS) => variable(`effect-${kebab(name)}`),
  gap: (name: keyof typeof GAP_UNITS) => variable(`gap-${name}`),
  inset: (name: keyof typeof INSET_UNITS | "page" | "band") => variable(`inset-${name}`),
  radius: (name: keyof typeof RADII) => variable(`radius-${name}`),
  textSize: (step: keyof typeof TYPE_STEPS) => variable(`text-${step}-size`),
  textLineHeight: (step: keyof typeof TYPE_STEPS) => variable(`text-${step}-line-height`),
  font: (stack: keyof typeof FONT_STACKS) => variable(`font-${stack}`),
  elevation: (name: keyof typeof SHADOWS) => variable(`elevation-${name}`),
  duration: (name: keyof typeof DURATIONS_MS) => variable(`duration-${name}`),
  easing: (name: keyof typeof EASINGS) => variable(`easing-${name}`),
  frame: (family: string, size: string, property: keyof FrameSpec) => variable(`${family}-${size}-${kebab(property)}`),
};

function units(count: number) {
  return `calc(${vars.unit} * ${count})`;
}

function declare(name: string, value: string | number) {
  return `--cdb-${name}: ${value};`;
}

/** Everything that doesn't change with the color scheme. */
export function scaleDeclarations() {
  const declarations = [declare("unit", UNIT), declare("radius-base", BASE_RADIUS)];

  for (const [name, count] of Object.entries(GAP_UNITS)) declarations.push(declare(`gap-${name}`, units(count)));
  for (const [name, count] of Object.entries(INSET_UNITS)) declarations.push(declare(`inset-${name}`, units(count)));
  declarations.push(declare("inset-page", units(PAGE_INSET_UNITS.base)));
  declarations.push(declare("inset-band", units(BAND_INSET_UNITS.base)));
  for (const [name, value] of Object.entries(RADII)) declarations.push(declare(`radius-${name}`, value));
  for (const [step, { size, lineHeight }] of Object.entries(TYPE_STEPS)) {
    declarations.push(declare(`text-${step}-size`, size), declare(`text-${step}-line-height`, lineHeight));
  }
  for (const [stack, value] of Object.entries(FONT_STACKS)) declarations.push(declare(`font-${stack}`, value));
  for (const [name, value] of Object.entries(SHADOWS)) declarations.push(declare(`elevation-${name}`, value));
  for (const [name, value] of Object.entries(DURATIONS_MS)) declarations.push(declare(`duration-${name}`, `${value}ms`));
  for (const [name, value] of Object.entries(EASINGS)) declarations.push(declare(`easing-${name}`, value));

  for (const [family, sizes] of Object.entries(FRAMES)) {
    for (const [size, spec] of Object.entries(sizes) as [string, FrameSpec][]) {
      for (const property of ["height", "paddingX", "paddingXWithIcon", "paddingY", "gap", "iconSize"] as const) {
        const count = spec[property];
        if (count !== undefined) declarations.push(declare(`${family}-${size}-${kebab(property)}`, units(count)));
      }
    }
  }

  return declarations.join("\n");
}

/** Page gutters from the `md` breakpoint up. */
export function wideScaleDeclarations() {
  return [declare("inset-page", units(PAGE_INSET_UNITS.md)), declare("inset-band", units(BAND_INSET_UNITS.md))].join(
    "\n",
  );
}

export function colorDeclarations(scheme: ColorScheme) {
  const roles = Object.entries(COLOR_ROLES).map(([role, values]) => declare(`color-${kebab(role)}`, values[scheme]));
  const effects = Object.entries(SCHEME_EFFECTS).map(([name, values]) =>
    declare(`effect-${kebab(name)}`, values[scheme]),
  );
  return [...roles, ...effects].join("\n");
}
