"use client";

import type { ComponentProps } from "react";
import styled from "styled-components";
import { theme } from "../theme";

/*
 * shadcn also pads a header with `.border-b` and a footer with `.border-t` (`[.border-b]:pb-6`). Those hooks are
 * Tailwind classes, so here a bordered header or footer sets its own padding.
 */

export function Card(props: ComponentProps<"div">) {
  return <StyledCard data-slot="card" {...props} />;
}

export function CardHeader(props: ComponentProps<"div">) {
  return <StyledCardHeader data-slot="card-header" {...props} />;
}

export function CardTitle(props: ComponentProps<"div">) {
  return <StyledCardTitle data-slot="card-title" {...props} />;
}

export function CardDescription(props: ComponentProps<"div">) {
  return <StyledCardDescription data-slot="card-description" {...props} />;
}

export function CardAction(props: ComponentProps<"div">) {
  return <StyledCardAction data-slot="card-action" {...props} />;
}

export function CardContent(props: ComponentProps<"div">) {
  return <StyledCardContent data-slot="card-content" {...props} />;
}

export function CardFooter(props: ComponentProps<"div">) {
  return <StyledCardFooter data-slot="card-footer" {...props} />;
}

const StyledCard = styled.div`
  ${theme.surface.card}
  ${theme.flex.column.gap("block")}
  padding-block: ${theme.inset.card};
`;

const StyledCardHeader = styled.div`
  container: card-header / inline-size;
  ${theme.grid.gap("inline")}
  grid-auto-rows: min-content;
  grid-template-rows: auto auto;
  align-items: start;
  padding-inline: ${theme.inset.card};

  &:has([data-slot="card-action"]) {
    grid-template-columns: 1fr auto;
  }
`;

const StyledCardTitle = styled.div`
  ${theme.type.heading.leading("none")}
`;

const StyledCardDescription = styled.div`
  ${theme.type.body.secondary}
`;

const StyledCardAction = styled.div`
  grid-column-start: 2;
  grid-row: span 2 / span 2;
  grid-row-start: 1;
  align-self: start;
  justify-self: end;
`;

const StyledCardContent = styled.div`
  padding-inline: ${theme.inset.card};
`;

const StyledCardFooter = styled.div`
  ${theme.flex.alignCenter}
  padding-inline: ${theme.inset.card};
`;
