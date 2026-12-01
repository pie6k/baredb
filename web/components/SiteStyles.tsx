"use client";

import { createGlobalStyle } from "styled-components";
import { theme } from "../ui/theme";

/** Site-wide styles on top of the theme's reset: highlighted code in both schemes, selection, anchors. */
export const SiteStyles = createGlobalStyle`
  html {
    scroll-padding-top: ${theme.size(20)};
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
  }

  ::selection {
    ${theme.color.brand.alpha(25).asBg}
  }

  /* Shiki renders both themes as variables (defaultColor: false); the scheme picks one. */
  .shiki,
  .shiki span {
    color: var(--shiki-light);
    font-style: var(--shiki-light-font-style);
    font-weight: var(--shiki-light-font-weight);
  }
  [data-scheme="dark"] .shiki,
  [data-scheme="dark"] .shiki span {
    color: var(--shiki-dark);
    font-style: var(--shiki-dark-font-style);
    font-weight: var(--shiki-dark-font-weight);
  }
`;
