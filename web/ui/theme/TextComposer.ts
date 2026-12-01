import { TypeComposer } from "../stylings";
import { BREAKPOINTS, type TypeStep } from "./values/scales";
import { vars } from "./variables";

export type TextTone = "primary" | "secondary" | "danger" | "accent" | "onAccent" | "inherit";

/** The theme's text styles: the type composer with its tones by name and responsive steps. */
export class TextComposer extends TypeComposer<TextTone> {
  /** Supporting text: descriptions, metadata. */
  get secondary() {
    return this.tone("secondary");
  }

  get primary() {
    return this.tone("primary");
  }

  get danger() {
    return this.tone("danger");
  }

  get mono() {
    return this.add(`font-family: ${vars.font("mono")};`);
  }

  /** Switches to another step of the type scale from a breakpoint up. */
  from(breakpoint: keyof typeof BREAKPOINTS, step: TypeStep) {
    return this.add(
      `@media (width >= ${BREAKPOINTS[breakpoint]}) { font-size: ${vars.textSize(step)}; line-height: ${vars.textLineHeight(step)}; }`,
    );
  }
}
