"use client";

import { CheckIcon, CopyIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import styled from "styled-components";
import { theme } from "../ui/theme";

const LANGUAGE_LABELS: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  json: "JSON",
  bash: "Terminal",
  sh: "Terminal",
  prisma: "Prisma",
  swift: "Swift",
  sql: "SQL",
  text: "Text",
  txt: "Text",
};

export function CopyButton({ getText }: { getText: () => string }) {
  const [copied, setCopied] = useState(false);
  return (
    <CopyTrigger
      type="button"
      aria-label={copied ? "Copied" : "Copy code"}
      data-copied={copied || undefined}
      onClick={async () => {
        await navigator.clipboard.writeText(getText());
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </CopyTrigger>
  );
}

/** A code block with a header naming its file or language and a copy button. `children` is the highlighted `<pre>`. */
export function CodeFrameShell({
  title,
  language,
  children,
  className,
  wrap,
}: {
  title?: string;
  language?: string;
  children: ReactNode;
  className?: string;
  wrap?: boolean;
}) {
  const body = useRef<HTMLDivElement>(null);
  const label = title ?? (language ? (LANGUAGE_LABELS[language] ?? language) : undefined);
  return (
    <Frame className={className} data-slot="code-frame">
      <Header data-has-title={title ? true : undefined}>
        <span>{label}</span>
        <CopyButton getText={() => body.current?.querySelector("pre")?.textContent ?? ""} />
      </Header>
      <Body ref={body} data-slot="code-body" data-wrap={wrap || undefined}>{children}</Body>
    </Frame>
  );
}

/** A snippet highlighted on the server (`highlight()`), as HTML. */
export function CodeFrame({
  html,
  title,
  language,
  className,
  wrap,
}: {
  html: string;
  title?: string;
  language?: string;
  className?: string;
  /** Soft-wrap long lines instead of scrolling, for narrow side-by-side columns. */
  wrap?: boolean;
}) {
  return (
    <CodeFrameShell title={title} language={language} className={className} wrap={wrap}>
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </CodeFrameShell>
  );
}

export const Frame = styled.div`
  position: relative;
  min-width: 0;
  overflow: hidden;
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.lg};
  ${theme.color.code.asBg}
`;

const Header = styled.div`
  ${theme.flex.alignCenter.justifyBetween.gap("inline")}
  height: ${theme.size(10)};
  padding-inline: ${theme.size(4)} ${theme.size(1.5)};
  border-bottom: 1px solid ${theme.color.border};
  ${theme.type.caption.secondary}

  &[data-has-title] {
    font-family: ${theme.font.mono};
  }
`;

export const Body = styled.div`
  & pre {
    overflow-x: auto;
    padding: ${theme.size(4)};
    background: transparent !important;
    ${theme.type.code}
    font-size: 0.8125rem;
    line-height: 1.7;
    tab-size: 2;
  }
  & code {
    font-family: ${theme.font.mono};
  }
  &[data-wrap] pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
`;

const CopyTrigger = styled.button`
  ${theme.flex.center}
  width: ${theme.size(7)};
  height: ${theme.size(7)};
  border-radius: ${theme.radius.md};
  ${theme.color.textSecondary.asColor}
  ${theme.color.ghost.interactive.asBg}
  ${theme.motion.transition("colors")}
  ${theme.icon.size(theme.size(3.5))}
  cursor: pointer;
  ${theme.state.hover(theme.color.text.asColor)}
  ${theme.state.focusRing}

  &[data-copied] {
    ${theme.color.success.asColor}
  }
`;
