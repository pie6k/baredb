/**
 * What a composer reads as wherever styles are written: its CSS. Typed as a string because that is what it becomes
 * there. styled-components stringifies an interpolated object once, through `toString()`, so a styled component built
 * from composers stays static; stylings 1.x composers were functions, which styled-components re-runs on every render.
 */
export type Styles<C extends Composer = Composer> = C & string;

type ComposerConstructor<C extends Composer> = new (styles: readonly string[], config: ComposerConfigOf<C>) => C;

type ComposerConfigOf<C> = C extends Composer<infer Config> ? Config : never;

/**
 * An immutable chain of style choices. Every getter or method returns a new composer, so a shared one
 * (`theme.control.md`) can be refined anywhere without affecting other uses. Subclasses add vocabulary with `add`
 * (append CSS) and `update` (change the config their `compileConfig` turns into CSS).
 */
export class Composer<Config extends object = object> {
  private compiled: string | undefined;

  constructor(
    protected readonly styles: readonly string[],
    protected readonly config: Config,
  ) {}

  protected add(style: string): Styles<this> {
    return this.create([...this.styles, style], this.config);
  }

  protected update(changes: Partial<Config>): Styles<this> {
    return this.create(this.styles, { ...this.config, ...changes });
  }

  private create(styles: readonly string[], config: Config): Styles<this> {
    const Constructor = this.constructor as ComposerConstructor<this>;
    return new Constructor(styles, config as ComposerConfigOf<this>) as Styles<this>;
  }

  /** The CSS the config stands for, placed before the appended styles so those can refine it. */
  protected compileConfig(): string {
    return "";
  }

  toString(): string {
    this.compiled ??= [this.compileConfig(), ...this.styles].filter(Boolean).join("\n");
    return this.compiled;
  }
}

/** Creates the first link of a chain; every later one comes from its getters and methods. */
export function compose<C extends Composer>(
  Constructor: new (styles: readonly string[], config: ComposerConfigOf<C>) => C,
  config: ComposerConfigOf<C>,
): Styles<C> {
  return new Constructor([], config) as Styles<C>;
}
