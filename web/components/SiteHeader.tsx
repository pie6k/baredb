"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import styled from "styled-components";
import { Button } from "../ui/components/Button";
import { theme } from "../ui/theme";
import { GitHubIcon } from "./GitHubIcon";
import { SearchButton } from "./SearchDialog";
import { GITHUB_URL } from "./site";
import { ThemeToggle } from "./ThemeToggle";
import { Wordmark } from "./Wordmark";

/** The header's height, which in-page anchors scroll clear of. */
export const HEADER_HEIGHT = theme.size(14);

const NAV_LINKS = [
  { href: "/docs", label: "Docs", match: (path: string) => path.startsWith("/docs") && !path.startsWith("/docs/quick-start") && !path.startsWith("/docs/how-it-works") },
  { href: "/docs/quick-start", label: "Quick start", match: (path: string) => path.startsWith("/docs/quick-start") },
  { href: "/docs/how-it-works", label: "How it works", match: (path: string) => path.startsWith("/docs/how-it-works") },
];

export function SiteHeader({ wide = false }: { wide?: boolean }) {
  const pathname = usePathname();
  return (
    <Bar>
      <SkipLink href="#main">Skip to content</SkipLink>
      <Inner data-wide={wide || undefined}>
        <Wordmark />
        <Nav aria-label="Main">
          {NAV_LINKS.map(({ href, label, match }) => (
            <NavLink key={href} href={href} data-active={match(pathname) || undefined}>
              {label}
            </NavLink>
          ))}
        </Nav>
        <Actions>
          <SearchButton />
          <ThemeToggle />
          <Button variant="ghost" size="icon-sm" asChild>
            <a href={GITHUB_URL} target="_blank" rel="noreferrer" aria-label="clientdb on GitHub">
              <GitHubIcon />
            </a>
          </Button>
        </Actions>
      </Inner>
    </Bar>
  );
}

const Bar = styled.header`
  position: sticky;
  top: 0;
  z-index: ${theme.z.sticky};
  border-bottom: 1px solid ${theme.color.border.alpha(70)};
  ${theme.color.canvas.alpha(80).asBg}
  backdrop-filter: saturate(1.8) blur(${theme.size(3)});
`;

const Inner = styled.div`
  ${theme.flex.alignCenter.gap("section")}
  height: ${HEADER_HEIGHT};
  width: 100%;
  max-width: ${theme.container.page};
  margin-inline: auto;
  padding-inline: ${theme.inset.page};

  &[data-wide] {
    max-width: ${theme.size(360)};
  }
`;

const Nav = styled.nav`
  display: none;
  gap: ${theme.gap.tight};

  ${theme.media.md} {
    display: flex;
  }
`;

const NavLink = styled(Link)`
  ${theme.control.sm.layout.height.paddingX.radius}
  ${theme.type.body.secondary}
  ${theme.motion.transition("colors")}
  ${theme.state.hover(theme.color.text.asColor)}

  &[data-active] {
    ${theme.color.text.asColor}
    font-weight: 500;
  }
  &:focus-visible {
    outline: 2px solid ${theme.color.focus};
    outline-offset: 2px;
  }
`;

const Actions = styled.div`
  ${theme.flex.alignCenter.gap("tight")}
  margin-left: auto;

  & > button:first-child {
    margin-right: ${theme.gap.inline};
  }
`;

const SkipLink = styled.a`
  position: absolute;
  top: ${theme.size(2)};
  left: ${theme.size(2)};
  z-index: ${theme.z.overlay};
  ${theme.control.sm.layout.height.paddingX.radius}
  ${theme.color.accent.asSurface}
  ${theme.type.body}
  transform: translateY(-200%);

  &:focus-visible {
    transform: none;
  }
`;
