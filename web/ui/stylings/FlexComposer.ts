import { Composer } from "./Composer";

export interface LayoutConfig<Gap extends string> {
  /** The named gaps the layout may use; `gap(name)` accepts only these. */
  gaps: Record<Gap, string>;
}

/** Alignment shared by flex and grid layouts. */
abstract class AlignmentComposer<Gap extends string> extends Composer<LayoutConfig<Gap>> {
  gap(name: Gap) {
    return this.add(`gap: ${this.config.gaps[name]};`);
  }

  columnGap(name: Gap) {
    return this.add(`column-gap: ${this.config.gaps[name]};`);
  }

  rowGap(name: Gap) {
    return this.add(`row-gap: ${this.config.gaps[name]};`);
  }

  get alignStart() {
    return this.add("align-items: flex-start;");
  }

  get alignCenter() {
    return this.add("align-items: center;");
  }

  get alignEnd() {
    return this.add("align-items: flex-end;");
  }

  get alignStretch() {
    return this.add("align-items: stretch;");
  }

  get alignBaseline() {
    return this.add("align-items: baseline;");
  }

  get justifyStart() {
    return this.add("justify-content: flex-start;");
  }

  get justifyCenter() {
    return this.add("justify-content: center;");
  }

  get justifyEnd() {
    return this.add("justify-content: flex-end;");
  }

  get justifyBetween() {
    return this.add("justify-content: space-between;");
  }

  /** Centered on both axes. */
  get center() {
    return this.alignCenter.justifyCenter;
  }
}

/** `display: flex` with its direction, alignment, wrapping and a named gap. A row unless `column` says otherwise. */
export class FlexComposer<Gap extends string> extends AlignmentComposer<Gap> {
  protected override compileConfig() {
    return "display: flex;";
  }

  get row() {
    return this.add("flex-direction: row;");
  }

  get column() {
    return this.add("flex-direction: column;");
  }

  get inline() {
    return this.add("display: inline-flex;");
  }

  get wrap() {
    return this.add("flex-wrap: wrap;");
  }

  get reverse() {
    return this.add("flex-direction: row-reverse;");
  }
}

/** `display: grid` with a column template, alignment and a named gap. */
export class GridComposer<Gap extends string> extends AlignmentComposer<Gap> {
  protected override compileConfig() {
    return "display: grid;";
  }

  /** `columns(2)` is two equal columns; a string is a template (`"auto 1fr"`). */
  columns(columns: number | string) {
    const template = typeof columns === "number" ? `repeat(${columns}, minmax(0, 1fr))` : columns;
    return this.add(`grid-template-columns: ${template};`);
  }

  rows(rows: number | string) {
    const template = typeof rows === "number" ? `repeat(${rows}, minmax(0, 1fr))` : rows;
    return this.add(`grid-template-rows: ${template};`);
  }

  get inline() {
    return this.add("display: inline-grid;");
  }

  get placeCenter() {
    return this.add("place-items: center;");
  }
}
