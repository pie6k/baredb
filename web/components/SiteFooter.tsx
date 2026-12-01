"use client";

import Link from "next/link";
import styled from "styled-components";
import { theme } from "../ui/theme";
import { GITHUB_URL } from "./site";
import { Wordmark } from "./Wordmark";

const COLUMNS = [
  {
    title: "Learn",
    links: [
      { href: "/docs", label: "Introduction" },
      { href: "/docs/quick-start", label: "Quick start" },
      { href: "/docs/how-it-works", label: "How it works" },
      { href: "/docs/reference/faq", label: "FAQ" },
    ],
  },
  {
    title: "Build",
    links: [
      { href: "/docs/server/permissions", label: "Permissions" },
      { href: "/docs/client/queries", label: "Client API" },
      { href: "/docs/transports/http", label: "Next.js handler" },
      { href: "/docs/swift", label: "Swift" },
    ],
  },
  {
    title: "Project",
    links: [
      { href: GITHUB_URL, label: "GitHub" },
      { href: "/docs/reference/protocol", label: "Protocol spec" },
      { href: "/docs/reference/benchmarks", label: "Benchmarks" },
    ],
  },
];

export function SiteFooter() {
  return (
    <Footer>
      <Inner>
        <Brand>
          <Wordmark />
          <Tagline>A data layer that makes your app feel instant. Your Postgres, in every browser tab, kept in sync.</Tagline>
        </Brand>
        {COLUMNS.map((column) => (
          <Column key={column.title} aria-label={column.title}>
            <ColumnTitle>{column.title}</ColumnTitle>
            <ul>
              {column.links.map(({ href, label }) => (
                <li key={label}>
                  {href.startsWith("http") ? (
                    <FooterAnchor href={href} target="_blank" rel="noreferrer">
                      {label}
                    </FooterAnchor>
                  ) : (
                    <FooterLink href={href}>{label}</FooterLink>
                  )}
                </li>
              ))}
            </ul>
          </Column>
        ))}
      </Inner>
    </Footer>
  );
}

const Footer = styled.footer`
  border-top: 1px solid ${theme.color.border};
  padding-block: ${theme.gap.region} ${theme.gap.section};
`;

const Inner = styled.div`
  width: 100%;
  max-width: ${theme.container.page};
  margin-inline: auto;
  padding-inline: ${theme.inset.page};
  ${theme.grid.columns(2).rowGap("section").columnGap("block")}

  ${theme.media.md} {
    ${theme.grid.columns("2fr repeat(3, minmax(0, 1fr))")}
  }
`;

const Brand = styled.div`
  ${theme.flex.column.alignStart.gap("related")}
  grid-column: 1 / -1;
  max-width: ${theme.size(72)};

  ${theme.media.md} {
    grid-column: auto;
  }
`;

const Tagline = styled.p`
  ${theme.type.body.secondary}
`;

const Column = styled.nav`
  ${theme.flex.column.gap("related")}

  ul {
    ${theme.flex.column.gap("inline")}
  }
`;

const ColumnTitle = styled.h2`
  ${theme.type.body.medium}
`;

const linkStyles = `
  ${theme.type.body.secondary}
  ${theme.motion.transition("colors")}
`;

const FooterLink = styled(Link)`
  ${linkStyles}
  ${theme.state.hover(theme.color.text.asColor)}
`;

const FooterAnchor = styled.a`
  ${linkStyles}
  ${theme.state.hover(theme.color.text.asColor)}
`;
