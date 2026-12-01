"use client";

import type { ReactNode } from "react";
import { TooltipProvider } from "../ui/components/Tooltip";
import { GlobalStyles } from "../ui/theme";
import { SiteStyles } from "./SiteStyles";
import { StyledComponentsRegistry } from "./StyledComponentsRegistry";

export function Providers({ children }: { children: ReactNode }) {
  return (
    <StyledComponentsRegistry>
      <GlobalStyles />
      <SiteStyles />
      <TooltipProvider>{children}</TooltipProvider>
    </StyledComponentsRegistry>
  );
}
