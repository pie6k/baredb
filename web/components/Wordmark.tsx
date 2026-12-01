"use client";

import Link from "next/link";
import styled from "styled-components";
import { theme } from "../ui/theme";

/** clientdb's mark (a replica stacked on its source, joined by a sync arc) and name, linking home. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <Brand href="/" className={className} aria-label="clientdb home">
      <LogoMark />
      clientdb
    </Brand>
  );
}

export function LogoMark({ size = 24 }: { size?: number }) {
  return (
    <Mark width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <rect x="1" y="1" width="22" height="22" rx="6" fill="currentColor" />
      <ellipse cx="12" cy="7.5" rx="6" ry="2.3" fill="none" stroke="var(--logo-fg)" strokeWidth="1.6" />
      <path d="M6 7.5v4.5c0 1.27 2.69 2.3 6 2.3s6-1.03 6-2.3V7.5" fill="none" stroke="var(--logo-fg)" strokeWidth="1.6" />
      <path d="M6 14v2.5c0 1.27 2.69 2.3 6 2.3 1.6 0 3.06-.24 4.13-.64" fill="none" stroke="var(--logo-fg)" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M15.6 16.4l1.1 1.3-1.5.9" fill="none" stroke="var(--logo-fg)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </Mark>
  );
}

const Brand = styled(Link)`
  ${theme.flex.alignCenter.gap("inline")}
  ${theme.type.bodyLarge.semibold.tracking("tight")}
  ${theme.color.text.asColor}
`;

const Mark = styled.svg`
  flex-shrink: 0;
  ${theme.color.brand.asColor}
  --logo-fg: ${theme.color.onBrand};
`;
