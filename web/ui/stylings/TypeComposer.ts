import { Composer } from "./Composer";

const LEADINGS = { none: "1", tight: "1.25", snug: "1.375", normal: "1.5", relaxed: "1.625" };

/** Letter spacing by intent: negative for large headlines, positive for small caps and spaced-out codes. */
const TRACKINGS = {
  /** Hero lines. */
  tightest: "-0.045em",
  /** Big headlines. */
  tighter: "-0.03em",
  /** Titles. */
  tight: "-0.025em",
  /** Small uppercase labels, digit groups. */
  wide: "0.04em",
  /** Keyboard shortcuts. */
  wider: "0.1em",
  /** One-time codes typed character by character. */
  spaced: "0.5em",
};

export interface TypeConfig<Tone extends string> {
  /** Unset inherits the parent's size. */
  size?: string;
  lineHeight: string;
  /** Unset inherits the parent's weight. */
  weight?: number;
  /** The text colors `tone(name)` and the named tone getters may set. */
  tones: Record<Tone, string>;
  letterSpacing?: string;
}

/** A text style: size with its line height and weight, refined with tone, alignment, wrapping and truncation. */
export class TypeComposer<Tone extends string> extends Composer<TypeConfig<Tone>> {
  protected override compileConfig() {
    const { size, lineHeight, weight, letterSpacing } = this.config;
    return [
      size === undefined ? "" : `font-size: ${size};`,
      `line-height: ${lineHeight};`,
      weight === undefined ? "" : `font-weight: ${weight};`,
      letterSpacing ? `letter-spacing: ${letterSpacing};` : "",
    ].join("");
  }

  tone(name: Tone) {
    return this.add(`color: ${this.config.tones[name]};`);
  }

  get regular() {
    return this.update({ weight: 400 });
  }

  get medium() {
    return this.update({ weight: 500 });
  }

  get semibold() {
    return this.update({ weight: 600 });
  }

  /** Weight 700. (Not `bold`: strings have a legacy `bold()` method, which composers, typed as strings, would shadow.) */
  get strong() {
    return this.update({ weight: 700 });
  }

  /** A named line height instead of the step's own: `none` for single-line labels, `snug` titles, `relaxed` prose. */
  leading(name: keyof typeof LEADINGS) {
    return this.update({ lineHeight: LEADINGS[name] });
  }

  tracking(name: keyof typeof TRACKINGS) {
    return this.update({ letterSpacing: TRACKINGS[name] });
  }

  /** Keeps the parent's font size, for parts that set only their leading or weight. */
  get inheritSize() {
    return this.update({ size: undefined });
  }

  /** Keeps the parent's weight: text inside a medium-weight control. */
  get inheritWeight() {
    return this.update({ weight: undefined });
  }

  get left() {
    return this.add("text-align: left;");
  }

  get center() {
    return this.add("text-align: center;");
  }

  get right() {
    return this.add("text-align: right;");
  }

  /** Headlines: lines of similar length. */
  get balance() {
    return this.add("text-wrap: balance;");
  }

  /** Paragraphs: no single word left on the last line. */
  get pretty() {
    return this.add("text-wrap: pretty;");
  }

  get nowrap() {
    return this.add("white-space: nowrap;");
  }

  /** One line, cut with an ellipsis. The element needs a bounded width (`min-width: 0` in flex rows). */
  get ellipsis() {
    return this.add("overflow: hidden; text-overflow: ellipsis; white-space: nowrap;");
  }

  lineClamp(lines: number) {
    return this.add(
      `display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: ${lines}; overflow: hidden;`,
    );
  }

  /** Digits of equal width, so numbers in columns and counters don't jitter. */
  get tabular() {
    return this.add("font-variant-numeric: tabular-nums;");
  }

  get uppercase() {
    return this.add("text-transform: uppercase;");
  }
}
