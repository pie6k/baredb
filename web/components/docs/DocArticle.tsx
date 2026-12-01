"use client";

import { ArrowLeftIcon, ArrowRightIcon, CheckIcon, CopyIcon, PencilIcon } from "lucide-react";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import styled from "styled-components";
import type { DocMeta, Heading } from "../../lib/docs";
import { Button } from "../../ui/components/Button";
import { theme } from "../../ui/theme";
import { HEADER_HEIGHT } from "../SiteHeader";
import { GITHUB_URL } from "../site";

interface DocArticleProps {
  title: string;
  description: string;
  section: string;
  headings: Heading[];
  editPath: string;
  /** The page as Markdown, for "Copy page". */
  markdown: string;
  prev: DocMeta | null;
  next: DocMeta | null;
  children: ReactNode;
}

export function DocArticle({ title, description, section, headings, editPath, markdown, prev, next, children }: DocArticleProps) {
  return (
    <Layout>
      <Article>
        <Header>
          <HeaderRow>
            <Eyebrow>{section}</Eyebrow>
            <CopyPage markdown={markdown} />
          </HeaderRow>
          <Title>{title}</Title>
          {description && <Description>{description}</Description>}
        </Header>
        <Prose>{children}</Prose>
        <Footer>
          <EditLink href={`${GITHUB_URL}/blob/cursor/sync-engine-v2-105e/web/content/docs/${editPath}`} target="_blank" rel="noreferrer">
            <PencilIcon aria-hidden />
            Edit this page on GitHub
          </EditLink>
          <Pager aria-label="Previous and next pages">
            {prev ? (
              <PagerLink href={prev.href} data-direction="prev">
                <PagerLabel>
                  <ArrowLeftIcon aria-hidden /> Previous
                </PagerLabel>
                <PagerTitle>{prev.navTitle}</PagerTitle>
              </PagerLink>
            ) : (
              <span />
            )}
            {next && (
              <PagerLink href={next.href} data-direction="next">
                <PagerLabel>
                  Next <ArrowRightIcon aria-hidden />
                </PagerLabel>
                <PagerTitle>{next.navTitle}</PagerTitle>
              </PagerLink>
            )}
          </Pager>
        </Footer>
      </Article>
      {headings.length > 1 && <TableOfContents headings={headings} />}
    </Layout>
  );
}

function CopyPage({ markdown }: { markdown: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="outline"
      size="xs"
      onClick={async () => {
        await navigator.clipboard.writeText(markdown);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
      {copied ? "Copied" : "Copy page as Markdown"}
    </Button>
  );
}

function TableOfContents({ headings }: { headings: Heading[] }) {
  const [active, setActive] = useState<string | null>(headings[0]?.id ?? null);

  useEffect(() => {
    const elements = headings.map((h) => document.getElementById(h.id)).filter((el): el is HTMLElement => el !== null);
    const onScroll = () => {
      const offset = 120;
      let current = elements[0]?.id ?? null;
      for (const el of elements) if (el.getBoundingClientRect().top - offset <= 0) current = el.id;
      setActive(current);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [headings]);

  return (
    <Toc aria-label="On this page">
      <TocTitle>On this page</TocTitle>
      <ul>
        {headings.map((heading) => (
          <li key={heading.id}>
            <TocLink href={`#${heading.id}`} data-depth={heading.depth} data-active={active === heading.id || undefined}>
              {heading.text}
            </TocLink>
          </li>
        ))}
      </ul>
    </Toc>
  );
}

const Layout = styled.div`
  ${theme.media.xl} {
    ${theme.grid.columns(`minmax(0, 1fr) ${theme.size(56)}`).columnGap("region")}
  }
`;

const Article = styled.article`
  min-width: 0;
  max-width: ${theme.container.prose};
  padding-block: ${theme.size(10)} ${theme.size(16)};
`;

const Header = styled.header`
  ${theme.flex.column.gap("inline")}
  padding-bottom: ${theme.size(6)};
  margin-bottom: ${theme.size(2)};
  border-bottom: 1px solid ${theme.color.border};
`;

const HeaderRow = styled.div`
  ${theme.flex.alignCenter.justifyBetween.gap("inline")}
`;

const Eyebrow = styled.p`
  ${theme.type.body.medium}
  ${theme.color.brand.asColor}
`;

const Title = styled.h1`
  ${theme.type.display.balance}
  font-size: clamp(1.875rem, 4vw, 2.25rem);
`;

const Description = styled.p`
  ${theme.type.lead.secondary.pretty}
  font-size: 1.125rem;
`;

/** Long-form docs typography: everything MDX emits that isn't a mapped component. */
const Prose = styled.div`
  ${theme.type.bodyLarge}
  line-height: 1.75;

  & > * + * {
    margin-top: ${theme.size(5)};
  }

  & h2,
  & h3 {
    position: relative;
    scroll-margin-top: calc(${HEADER_HEIGHT} + ${theme.size(6)});
  }
  & h2 {
    ${theme.type.title.tracking("tight")}
    font-size: 1.5rem;
    line-height: 1.3;
    margin-top: ${theme.size(14)};
    padding-top: ${theme.size(2)};
  }
  & h3 {
    ${theme.type.heading}
    font-size: 1.125rem;
    margin-top: ${theme.size(10)};
  }
  & h2 + *,
  & h3 + * {
    margin-top: ${theme.size(3)};
  }

  & p {
    ${theme.type.bodyLarge.pretty}
    line-height: 1.75;
  }
  & strong {
    font-weight: 600;
  }
  & a:not([data-slot]) {
    ${theme.color.brand.asColor}
    text-decoration-line: underline;
    text-decoration-color: ${theme.color.brand.alpha(35)};
    text-underline-offset: 3px;
    ${theme.motion.transition("colors")}
    ${theme.state.hover(`text-decoration-color: ${theme.color.brand};`)}
  }

  & ul,
  & ol {
    padding-left: ${theme.size(6)};
  }
  & ul {
    list-style: disc;
  }
  & ol {
    list-style: decimal;
  }
  & li {
    margin-top: ${theme.size(1.5)};
    padding-left: ${theme.size(1)};
  }
  & li::marker {
    ${theme.color.textSecondary.asColor}
  }
  & li > ul,
  & li > ol {
    margin-top: ${theme.size(1.5)};
  }

  & :not(pre) > code {
    padding: 0.15em 0.4em;
    border-radius: ${theme.radius.sm};
    border: 1px solid ${theme.color.border};
    ${theme.color.code.asBg}
    font-family: ${theme.font.mono};
    font-size: 0.85em;
    overflow-wrap: anywhere;
  }

  & blockquote {
    padding-left: ${theme.size(4)};
    border-left: 2px solid ${theme.color.border};
    ${theme.color.textSecondary.asColor}
  }

  & hr {
    border-color: ${theme.color.border};
    margin-block: ${theme.size(10)};
  }

  & [data-slot="code-frame"] {
    margin-block: ${theme.size(6)};
  }
`;

const Footer = styled.footer`
  ${theme.flex.column.gap("block")}
  margin-top: ${theme.size(16)};
  padding-top: ${theme.size(6)};
  border-top: 1px solid ${theme.color.border};
`;

const EditLink = styled.a`
  ${theme.flex.alignCenter.gap("inline")}
  width: fit-content;
  ${theme.type.body.secondary}
  ${theme.icon.size(theme.size(3.5))}
  ${theme.state.hover(theme.color.text.asColor)}
`;

const Pager = styled.nav`
  ${theme.grid.columns(2).gap("related")}
`;

const PagerLink = styled(Link)`
  ${theme.flex.column.gap("tight")}
  ${theme.surface.panel.padding}
  ${theme.motion.transition("colors")}
  ${theme.state.hover(`border-color: ${theme.color.brand.alpha(50)};`)}

  &[data-direction="next"] {
    align-items: flex-end;
    text-align: right;
    grid-column: 2;
  }
`;

const PagerLabel = styled.span`
  ${theme.flex.alignCenter.gap("tight")}
  ${theme.type.caption.secondary}
  ${theme.icon.size(theme.size(3.5))}
`;

const PagerTitle = styled.span`
  ${theme.type.body.medium}
`;

const Toc = styled.nav`
  display: none;

  ${theme.media.xl} {
    display: block;
    position: sticky;
    top: ${HEADER_HEIGHT};
    align-self: start;
    max-height: calc(100vh - ${HEADER_HEIGHT});
    overflow-y: auto;
    padding-block: ${theme.size(10)};
  }

  ul {
    ${theme.flex.column.gap("tight")}
  }
`;

const TocTitle = styled.p`
  ${theme.type.caption.medium.uppercase.tracking("wide")}
  ${theme.color.textSecondary.asColor}
  margin-bottom: ${theme.size(3)};
`;

const TocLink = styled.a`
  display: block;
  padding-block: ${theme.size(0.5)};
  ${theme.type.body.secondary}
  font-size: 0.8125rem;
  ${theme.motion.transition("colors")}
  ${theme.state.hover(theme.color.text.asColor)}

  &[data-depth="3"] {
    padding-left: ${theme.size(3)};
  }
  &[data-active] {
    ${theme.color.brand.asColor}
    font-weight: 500;
  }
`;
