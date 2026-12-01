import { SCHEME_ATTRIBUTE, type ColorScheme } from "../ui/theme/values/colors";

/** Where an explicit choice from the theme toggle is kept; without one, the system scheme counts. */
export const SCHEME_STORAGE_KEY = "clientdb:scheme";

/**
 * Runs in `<head>` before anything paints, so a dark-mode visitor never sees a flash of light. A stored choice wins;
 * otherwise the page follows the system scheme, including changes while it is open.
 */
export const COLOR_SCHEME_SCRIPT = `(() => {
  const root = document.documentElement;
  const query = matchMedia("(prefers-color-scheme: dark)");
  const apply = () => {
    let stored = null;
    try { stored = localStorage.getItem("${SCHEME_STORAGE_KEY}"); } catch {}
    const scheme = stored === "light" || stored === "dark" ? stored : query.matches ? "dark" : "light";
    root.setAttribute("${SCHEME_ATTRIBUTE}", scheme);
    root.style.colorScheme = scheme;
  };
  apply();
  query.addEventListener("change", apply);
})();`;

export function currentScheme(): ColorScheme {
  return document.documentElement.getAttribute(SCHEME_ATTRIBUTE) === "dark" ? "dark" : "light";
}

export function setScheme(scheme: ColorScheme) {
  const root = document.documentElement;
  root.setAttribute(SCHEME_ATTRIBUTE, scheme);
  root.style.colorScheme = scheme;
  try {
    localStorage.setItem(SCHEME_STORAGE_KEY, scheme);
  } catch {}
}
