import { Composer } from "./Composer";

/** The measurements of a box that recurs across the UI: a control, a field, a menu item. */
export interface FrameValues {
  height?: string;
  paddingX?: string;
  /** Inline padding once the box holds an icon next to its label (`:has(> svg)`), which reads as balanced. */
  paddingXWithIcon?: string;
  paddingY?: string;
  gap?: string;
  radius?: string;
  /** The size icons inside default to; an icon that sizes itself wins (zero specificity). */
  iconSize?: string;
  /** The text style that comes with the box (CSS). */
  text?: string;
  /** How the box lays out its content (CSS), such as a centered inline-flex row for buttons. */
  layout?: string;
}

type FramePart = "layout" | "height" | "minHeight" | "paddingX" | "paddingY" | "gap" | "radius" | "icon" | "text";

const ALL_PARTS: FramePart[] = ["layout", "height", "paddingX", "paddingY", "gap", "radius", "icon", "text"];

interface FrameConfig extends FrameValues {
  /** The parts picked with getters; none picked means the whole frame. */
  parts: readonly FramePart[];
  isSquare: boolean;
}

/**
 * One definition of a box's height, padding, gap, radius, icon size and text, compiled whole (`${theme.control.md}`)
 * or part by part (`${theme.control.md.height.radius}`), and adjusted per use with `with()`. Boxes that share a size
 * step line up because they read the same values.
 */
export class FrameComposer extends Composer<FrameConfig> {
  private pick(part: FramePart) {
    return this.update({ parts: [...this.config.parts, part] });
  }

  get layout() {
    return this.pick("layout");
  }

  get height() {
    return this.pick("height");
  }

  /** The frame's height as a minimum, for boxes whose content may wrap. */
  get minHeight() {
    return this.pick("minHeight");
  }

  get paddingX() {
    return this.pick("paddingX");
  }

  get paddingY() {
    return this.pick("paddingY");
  }

  get padding() {
    return this.paddingX.paddingY;
  }

  get gap() {
    return this.pick("gap");
  }

  get radius() {
    return this.pick("radius");
  }

  get icon() {
    return this.pick("icon");
  }

  get text() {
    return this.pick("text");
  }

  /** As wide as it is tall, with no inline padding: icon-only buttons. */
  get square() {
    return this.update({ isSquare: true });
  }

  /** Overrides some of the frame's values for this use. */
  with(values: Partial<FrameValues>) {
    return this.update(values);
  }

  /**
   * Pulls the box out by its inline padding, so a borderless control's label lines up with the text around it while
   * its hover fill still has room.
   */
  get escapeX() {
    return this.add(`margin-inline: calc(-1 * ${this.config.paddingX ?? "0px"});`);
  }

  protected override compileConfig() {
    const { parts, isSquare, height, paddingX, paddingXWithIcon, paddingY, gap, radius, iconSize, text, layout } =
      this.config;
    const picked = new Set(parts.length > 0 ? parts : ALL_PARTS);
    const css: string[] = [];

    if (picked.has("layout") && layout) css.push(layout);
    if (picked.has("height") && height) {
      css.push(`height: ${height};`);
      if (isSquare) css.push(`width: ${height};`);
    }
    if (picked.has("minHeight") && height) css.push(`min-height: ${height};`);
    if (picked.has("paddingX") && !isSquare && paddingX) {
      css.push(`padding-inline: ${paddingX};`);
      if (paddingXWithIcon) css.push(`&:has(> svg) { padding-inline: ${paddingXWithIcon}; }`);
    }
    if (picked.has("paddingY") && !isSquare && paddingY) css.push(`padding-block: ${paddingY};`);
    if (picked.has("gap") && gap) css.push(`gap: ${gap};`);
    if (picked.has("radius") && radius) css.push(`border-radius: ${radius};`);
    if (picked.has("icon") && iconSize) css.push(`& :where(svg) { width: ${iconSize}; height: ${iconSize}; }`);
    if (picked.has("text") && text) css.push(text);

    return css.join("\n");
  }
}

export function frame(values: FrameValues) {
  return new FrameComposer([], { ...values, parts: [], isSquare: false }) as FrameComposer & string;
}
