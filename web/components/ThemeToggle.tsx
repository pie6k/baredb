"use client";

import { MoonIcon, SunIcon } from "lucide-react";
import styled from "styled-components";
import { Button } from "../ui/components/Button";
import { theme } from "../ui/theme";
import { currentScheme, setScheme } from "./colorScheme";

/** Switches between light and dark. Both icons render; CSS shows the one for the scheme, so there is no hydration flash. */
export function ThemeToggle() {
  return (
    <Toggle
      variant="ghost"
      size="icon-sm"
      aria-label="Toggle dark mode"
      onClick={() => setScheme(currentScheme() === "dark" ? "light" : "dark")}
    >
      <SunIcon data-icon="sun" />
      <MoonIcon data-icon="moon" />
    </Toggle>
  );
}

const Toggle = styled(Button)`
  ${theme.color.textSecondary.asColor}

  & [data-icon="sun"] {
    display: none;
  }
  [data-scheme="dark"] & [data-icon="sun"] {
    display: block;
  }
  [data-scheme="dark"] & [data-icon="moon"] {
    display: none;
  }
`;
