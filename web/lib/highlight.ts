import type { ShikiTransformer } from "shiki";
import { codeToHtml } from "shiki";

export const SHIKI_THEMES = { light: "github-light", dark: "github-dark" } as const;

/** Labels a code block with its language and the `title="…"` from its fence meta, for the block's header. */
export const labelTransformer: ShikiTransformer = {
  name: "clientdb:label",
  pre(node) {
    node.properties["data-language"] = this.options.lang;
    const title = /title="([^"]+)"/.exec(this.options.meta?.__raw ?? "")?.[1];
    if (title) node.properties["data-title"] = title;
  },
};

/** Highlighted HTML for a snippet on a server-rendered page, both schemes at once. */
export function highlight(code: string, lang: string) {
  return codeToHtml(code.trim(), { lang, themes: SHIKI_THEMES, defaultColor: false });
}
