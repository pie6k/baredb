"use client";

import { AlertTriangleIcon, ArrowRightIcon, InfoIcon, LightbulbIcon, LinkIcon } from "lucide-react";
import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { CodeFrameShell } from "../CodeFrame";

type PreProps = ComponentProps<"pre"> & { "data-language"?: string; "data-title"?: string };

export function CodeBlock({ "data-language": language, "data-title": title, children, ...props }: PreProps) {
  return (
    <CodeFrameShell title={title} language={language}>
      <pre {...props}>{children}</pre>
    </CodeFrameShell>
  );
}

export function DocLink({ href = "", children, ...props }: ComponentProps<"a">) {
  if (href.startsWith("/") || href.startsWith("#")) {
    return (
      <Link href={href} {...props}>
        {children}
      </Link>
    );
  }
  return (
    <a href={href} target="_blank" rel="noreferrer" {...props}>
      {children}
    </a>
  );
}

function anchored(Tag: "h2" | "h3") {
  return function Heading({ id, children, ...props }: ComponentProps<"h2">) {
    return (
      <Tag id={id} {...props}>
        <AnchorLink href={`#${id}`} data-slot="anchor" aria-label="Link to this section">
          <LinkIcon />
        </AnchorLink>
        {children}
      </Tag>
    );
  };
}

export const Heading2 = anchored("h2");
export const Heading3 = anchored("h3");

export function Table(props: ComponentProps<"table">) {
  return (
    <TableScroll>
      <table {...props} />
    </TableScroll>
  );
}

const CALLOUTS = {
  note: { icon: InfoIcon, label: "Note" },
  tip: { icon: LightbulbIcon, label: "Tip" },
  warning: { icon: AlertTriangleIcon, label: "Watch out" },
};

export function Callout({ type = "note", title, children }: { type?: keyof typeof CALLOUTS; title?: string; children: ReactNode }) {
  const { icon: Icon, label } = CALLOUTS[type];
  return (
    <CalloutBox data-type={type} role="note">
      <Icon aria-hidden />
      <div>
        <CalloutTitle>{title ?? label}</CalloutTitle>
        <CalloutBody>{children}</CalloutBody>
      </div>
    </CalloutBox>
  );
}

const API_STATUSES = {
  existing: "Existing",
  changed: "Changed",
  proposed: "Proposed",
};

/** Where a piece of the public API stands: a pill, optionally followed by a one-line note. */
export function ApiStatus({ kind, children }: { kind: keyof typeof API_STATUSES; children?: ReactNode }) {
  return (
    <ApiStatusLine>
      <ApiStatusPill data-kind={kind}>{API_STATUSES[kind]}</ApiStatusPill>
      {children && <span>{children}</span>}
    </ApiStatusLine>
  );
}

export function Cards({ children }: { children: ReactNode }) {
  return <CardGrid>{children}</CardGrid>;
}

export function Card({ href, title, children }: { href: string; title: string; children?: ReactNode }) {
  return (
    <CardLink href={href} data-slot="card">
      <CardTitle>
        {title}
        <ArrowRightIcon aria-hidden />
      </CardTitle>
      {children && <CardText>{children}</CardText>}
    </CardLink>
  );
}

const AnchorLink = styled.a`
  position: absolute;
  left: calc(-1 * ${theme.size(6)});
  top: 50%;
  translate: 0 -50%;
  ${theme.flex.center}
  width: ${theme.size(5)};
  height: ${theme.size(5)};
  opacity: 0;
  ${theme.color.textSecondary.asColor}
  ${theme.icon.size(theme.size(3.5))}
  ${theme.motion.transition("opacity")}

  *:hover > & ,
  &:focus-visible {
    opacity: 1;
  }
`;

const TableScroll = styled.div`
  width: 100%;
  overflow-x: auto;
  margin-block: ${theme.gap.block};
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.lg};

  & table {
    width: 100%;
    ${theme.type.body}
  }
  & th {
    text-align: left;
    ${theme.type.body.medium}
    ${theme.color.sunken.alpha(60).asBg}
  }
  & th,
  & td {
    padding: ${theme.size(2.5)} ${theme.size(3.5)};
    border-bottom: 1px solid ${theme.color.border};
    vertical-align: top;
  }
  & tr:last-child td {
    border-bottom: 0;
  }
  & td code {
    white-space: nowrap;
  }
`;

const CalloutBox = styled.div`
  ${theme.grid.columns(`${theme.size(4)} 1fr`).gap("related")}
  margin-block: ${theme.gap.block};
  padding: ${theme.size(3.5)} ${theme.size(4)};
  border-radius: ${theme.radius.lg};
  border: 1px solid ${theme.color.brand.alpha(30)};
  ${theme.color.brandTint.asBg}
  ${theme.type.body}

  & > svg {
    width: ${theme.size(4)};
    height: ${theme.size(4)};
    margin-top: ${theme.size(0.5)};
    ${theme.color.brand.asColor}
  }

  &[data-type="warning"] {
    border-color: ${theme.color.warning.alpha(40)};
    background-color: ${theme.color.warning.alpha(8)};
    & > svg {
      ${theme.color.warning.asColor}
    }
  }
`;

const CalloutTitle = styled.p`
  ${theme.type.body.medium}
  margin-bottom: ${theme.size(1)};
`;

const CalloutBody = styled.div`
  ${theme.type.body.secondary}
  & p + p {
    margin-top: ${theme.size(2)};
  }
  & code {
    font-size: 0.8125rem;
  }
`;

const ApiStatusLine = styled.div`
  ${theme.flex.alignCenter.gap("inline")}
  flex-wrap: wrap;
  ${theme.type.body.secondary}

  & code {
    font-size: 0.8125rem;
  }
`;

const ApiStatusPill = styled.span`
  flex-shrink: 0;
  padding: 0.1em 0.6em;
  border-radius: 999px;
  border: 1px solid ${theme.color.border};
  ${theme.type.caption.medium.uppercase.tracking("wide")}
  ${theme.color.textSecondary.asColor}

  &[data-kind="changed"] {
    border-color: ${theme.color.warning.alpha(50)};
    background-color: ${theme.color.warning.alpha(10)};
    ${theme.color.warning.asColor}
  }
  &[data-kind="proposed"] {
    border-color: ${theme.color.brand.alpha(40)};
    ${theme.color.brandTint.asBg}
    ${theme.color.brand.asColor}
  }
`;

const CardGrid = styled.div`
  ${theme.grid.gap("related")}
  margin-block: ${theme.gap.block};

  ${theme.media.sm} {
    ${theme.grid.columns(2)}
  }
`;

const CardLink = styled(Link)`
  ${theme.flex.column.gap("tight")}
  ${theme.surface.panel.padding}
  text-decoration: none !important;
  ${theme.motion.transition("colors")}
  ${theme.state.hover(`border-color: ${theme.color.brand.alpha(50)}; background-color: ${theme.color.brandTint};`)}
`;

const CardTitle = styled.span`
  ${theme.flex.alignCenter.justifyBetween.gap("inline")}
  ${theme.type.heading}
  ${theme.color.text.asColor}
  ${theme.icon.size(theme.size(4))}
  ${theme.icon.color(theme.color.textSecondary)}
`;

const CardText = styled.span`
  ${theme.type.body.secondary}
`;
