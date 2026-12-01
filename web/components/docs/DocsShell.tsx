"use client";

import { MenuIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import styled from "styled-components";
import type { NavSection } from "../../lib/docs";
import { theme } from "../../ui/theme";
import { HEADER_HEIGHT } from "../SiteHeader";

/** Sidebar navigation beside the page; a drawer below `lg`. */
export function DocsShell({ nav, children }: { nav: NavSection[]; children: ReactNode }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  useEffect(() => setOpen(false), [pathname]);

  return (
    <Layout>
      <MobileBar>
        <MenuButton type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} aria-controls="docs-nav">
          {open ? <XIcon /> : <MenuIcon />}
          Menu
        </MenuButton>
      </MobileBar>
      <Sidebar id="docs-nav" data-open={open || undefined} aria-label="Docs">
        {nav.map((section) => (
          <Group key={section.title}>
            <GroupTitle>{section.title}</GroupTitle>
            <ul>
              {section.pages.map((page) => (
                <li key={page.href}>
                  <NavItem href={page.href} data-active={pathname === page.href || undefined}>
                    {page.navTitle}
                  </NavItem>
                </li>
              ))}
            </ul>
          </Group>
        ))}
      </Sidebar>
      <Main id="main">{children}</Main>
    </Layout>
  );
}

const SIDEBAR_WIDTH = theme.size(64);

const Layout = styled.div`
  width: 100%;
  max-width: ${theme.size(360)};
  margin-inline: auto;
  padding-inline: ${theme.inset.page};

  ${theme.media.lg} {
    ${theme.grid.columns(`${SIDEBAR_WIDTH} minmax(0, 1fr)`).columnGap("region")}
  }
`;

const MobileBar = styled.div`
  position: sticky;
  top: ${HEADER_HEIGHT};
  z-index: ${theme.z.raised};
  margin-inline: calc(-1 * ${theme.inset.page});
  padding: ${theme.size(2)} ${theme.inset.page};
  border-bottom: 1px solid ${theme.color.border};
  ${theme.color.canvas.alpha(90).asBg}
  backdrop-filter: blur(${theme.size(2)});

  ${theme.media.lg} {
    display: none;
  }
`;

const MenuButton = styled.button`
  ${theme.flex.alignCenter.gap("inline")}
  ${theme.control.sm.height.radius}
  padding-inline: ${theme.size(2)};
  margin-left: calc(-1 * ${theme.size(2)});
  ${theme.type.control}
  ${theme.color.ghost.interactive.asBg}
  ${theme.icon.size(theme.size(4))}
  cursor: pointer;
`;

const Sidebar = styled.nav`
  ${theme.flex.column.gap("block")}
  padding-block: ${theme.size(8)};

  ${theme.media.belowLg} {
    display: none;
    position: fixed;
    inset: calc(${HEADER_HEIGHT} + ${theme.size(12)}) 0 0 0;
    z-index: ${theme.z.floating};
    overflow-y: auto;
    padding-inline: ${theme.inset.page};
    ${theme.color.canvas.asBg}

    &[data-open] {
      display: flex;
    }
  }

  ${theme.media.lg} {
    position: sticky;
    top: ${HEADER_HEIGHT};
    align-self: start;
    max-height: calc(100vh - ${HEADER_HEIGHT});
    overflow-y: auto;
    overscroll-behavior: contain;
    padding-right: ${theme.size(2)};
  }
`;

const Group = styled.div`
  ${theme.flex.column.gap("inline")}

  ul {
    ${theme.flex.column}
    border-left: 1px solid ${theme.color.border};
  }
`;

const GroupTitle = styled.p`
  ${theme.type.caption.medium.uppercase.tracking("wide")}
  ${theme.color.textSecondary.asColor}
  padding-left: ${theme.size(3)};
`;

const NavItem = styled(Link)`
  display: block;
  margin-left: -1px;
  padding: ${theme.size(1.25)} ${theme.size(3)};
  border-left: 1px solid transparent;
  ${theme.type.body.secondary}
  ${theme.motion.transition("colors")}
  ${theme.state.hover(`color: ${theme.color.text}; border-left-color: ${theme.color.textSecondary};`)}

  &[data-active] {
    ${theme.color.brand.asColor}
    border-left-color: ${theme.color.brand};
    font-weight: 500;
  }
  &:focus-visible {
    outline: 2px solid ${theme.color.focus};
    outline-offset: -2px;
  }
`;

const Main = styled.main`
  min-width: 0;
`;
