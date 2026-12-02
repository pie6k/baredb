"use client";

import type { ReactNode } from "react";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { HEADER_HEIGHT } from "../SiteHeader";

/** The marketing pages' content width, with the page gutter. */
export const Container = styled.div`
  width: 100%;
  max-width: ${theme.container.page};
  margin-inline: auto;
  padding-inline: ${theme.inset.page};
`;

export const Section = styled.section`
  padding-block: ${theme.inset.band};
  scroll-margin-top: ${HEADER_HEIGHT};

  & + & {
    border-top: 1px solid ${theme.color.border.alpha(60)};
  }
`;

/** A section or closing headline: display size on phones, headline size from `md` up. */
export const Headline = styled.h2`
  ${theme.type.display.balance}

  ${theme.media.md} {
    ${theme.type.headline}
  }
`;

/** The intro line under a headline. */
export const Lead = styled.p`
  ${theme.type.lead.secondary.pretty}
`;

export function SectionHeader({
  eyebrow,
  title,
  lead,
  id,
  align = "center",
}: {
  eyebrow: string;
  title: ReactNode;
  lead?: ReactNode;
  /** Id of the title, for the section's `aria-labelledby`. */
  id: string;
  align?: "center" | "left";
}) {
  return (
    <Header data-align={align}>
      <Eyebrow>{eyebrow}</Eyebrow>
      <Headline id={id}>{title}</Headline>
      {lead && <Lead>{lead}</Lead>}
    </Header>
  );
}

const Header = styled.div`
  ${theme.flex.column.alignCenter.gap("related")}
  max-width: ${theme.size(170)};
  margin: 0 auto ${theme.gap.section};
  text-align: center;

  &[data-align="left"] {
    align-items: flex-start;
    text-align: left;
    margin-inline: 0;
  }

  ${theme.media.md} {
    margin-bottom: ${theme.gap.region};
  }
`;

export const Eyebrow = styled.p`
  padding: ${theme.size(1)} ${theme.size(3.5)};
  border: 1px solid ${theme.color.brand.alpha(30)};
  border-radius: ${theme.radius.full};
  ${theme.color.brandTint.asBg}
  ${theme.color.brand.asColor}
  ${theme.type.bodyLarge.semibold}
`;
