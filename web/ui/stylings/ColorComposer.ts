import { Composer } from "./Composer";

/**
 * How interaction states follow from a color: each state mixes the color toward `toward` (normally the page
 * background) by a fixed share, in OKLab, a perceptual space, so equal shares look like equal steps on any color.
 * Moving toward the page softens a fill in both schemes: a dark fill on a light page lightens, a light fill on a
 * dark page darkens. Computed where the color is used, so a color overridden anywhere in the tree (a team's brand)
 * gets its states without restating them.
 */
export interface StateDerivation {
  toward: string;
  hoverPercent: number;
  activePercent: number;
}

type ColorTarget = "background-color" | "color" | "border-color" | "fill" | "outline-color" | "text-decoration-color";

interface ColorConfig {
  value: string;
  /** The readable color on this one used as a fill; `asSurface` sets both. */
  on?: string;
  /** Explicit state colors, for roles whose states aren't a step of their own color (a transparent ghost). */
  hover?: string;
  active?: string;
  derivation?: StateDerivation;
  targets: readonly ColorTarget[];
  isSurface: boolean;
  isInteractive: boolean;
}

export function mixColors(color: string, toward: string, percent: number) {
  return `color-mix(in oklab, ${color}, ${toward} ${percent}%)`;
}

/** The color at `percent` opacity, as Tailwind's `/50` modifier mixes it. */
export function withAlpha(color: string, percent: number) {
  return `color-mix(in oklab, ${color} ${percent}%, transparent)`;
}

/**
 * A color role. On its own it compiles to its value (`border: 1px solid ${theme.color.border}`); `asBg`, `asColor`,
 * `asBorder`... apply it to properties, `asSurface` sets a fill with its readable foreground, and `interactive` adds
 * the hover and active states.
 */
export class ColorComposer extends Composer<ColorConfig> {
  private target(target: ColorTarget) {
    return this.update({ targets: [...this.config.targets, target] });
  }

  get asBg() {
    return this.target("background-color");
  }

  get asColor() {
    return this.target("color");
  }

  get asBorder() {
    return this.target("border-color");
  }

  get asFill() {
    return this.target("fill");
  }

  get asOutline() {
    return this.target("outline-color");
  }

  get asDecoration() {
    return this.target("text-decoration-color");
  }

  /** The color as a background with its readable foreground. */
  get asSurface() {
    return this.update({ targets: [...this.config.targets, "background-color"], isSurface: true });
  }

  /** Adds hover (where the pointer can hover) and active states to the applied properties. */
  get interactive() {
    return this.update({ isInteractive: true });
  }

  /** The color at `percent` opacity; its states follow from the translucent color. */
  alpha(percent: number) {
    return this.update({ value: withAlpha(this.config.value, percent) });
  }

  /** The hover state on its own, as a value. */
  get hoverValue(): string {
    const { value, hover, derivation } = this.config;
    return hover ?? (derivation ? mixColors(value, derivation.toward, derivation.hoverPercent) : value);
  }

  /** The active (pressed) state on its own, as a value. */
  get activeValue(): string {
    const { value, active, derivation } = this.config;
    return active ?? (derivation ? mixColors(value, derivation.toward, derivation.activePercent) : this.hoverValue);
  }

  private declarations(value: string) {
    return this.config.targets.map((target) => `${target}: ${value};`).join("");
  }

  protected override compileConfig() {
    const { value, on, targets, isSurface, isInteractive } = this.config;
    if (targets.length === 0) return value;

    const css = [this.declarations(value)];
    if (isSurface && on) css.push(`color: ${on};`);
    if (isInteractive) {
      css.push(`@media (hover: hover) { &:hover { ${this.declarations(this.hoverValue)} } }`);
      css.push(`&:active { ${this.declarations(this.activeValue)} }`);
    }
    return css.join("\n");
  }
}

export function color(config: Omit<ColorConfig, "targets" | "isSurface" | "isInteractive">) {
  return new ColorComposer([], { ...config, targets: [], isSurface: false, isInteractive: false }) as ColorComposer &
    string;
}
