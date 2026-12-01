import { Composer } from "../stylings";
import { vars } from "./variables";

interface SurfaceConfig {
  fill?: string;
  text?: string;
  radius: string;
  /** The elevation's CSS. */
  elevation?: string;
  inset: string;
  hasBorder: boolean;
  isDashed?: boolean;
  hasPadding?: boolean;
}

/**
 * A surface: fill, foreground, border, corner radius and elevation, with its own inset when `padding` asks for it.
 * `theme.surface.card` styles a card; `theme.surface.card.padding` pads it as cards are padded.
 */
export class SurfaceComposer extends Composer<SurfaceConfig> {
  /** Adds the surface's own inset as padding. */
  get padding() {
    return this.update({ hasPadding: true });
  }

  /** Without its shadow. */
  get flat() {
    return this.update({ elevation: undefined });
  }

  get borderless() {
    return this.update({ hasBorder: false });
  }

  /** A dashed border, for drop targets and placeholders for content still to come. */
  get dashed() {
    return this.update({ hasBorder: true, isDashed: true });
  }

  radius(radius: string) {
    return this.update({ radius });
  }

  protected override compileConfig() {
    const { fill, text, radius, elevation, inset, hasBorder, isDashed, hasPadding } = this.config;
    return [
      fill ? `background-color: ${fill};` : "",
      text ? `color: ${text};` : "",
      hasBorder ? `border: ${isDashed ? "2px dashed" : "1px solid"} ${vars.color("border")};` : "",
      `border-radius: ${radius};`,
      elevation ?? "",
      hasPadding ? `padding: ${inset};` : "",
    ].join("\n");
  }
}
