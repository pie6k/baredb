"use client";

import type { ComponentProps } from "react";
import styled from "styled-components";
import { theme } from "../theme";

export function Table(props: ComponentProps<"table">) {
  return (
    <StyledContainer data-slot="table-container">
      <StyledTable data-slot="table" {...props} />
    </StyledContainer>
  );
}

export function TableHeader(props: ComponentProps<"thead">) {
  return <StyledHeader data-slot="table-header" {...props} />;
}

export function TableBody(props: ComponentProps<"tbody">) {
  return <StyledBody data-slot="table-body" {...props} />;
}

export function TableFooter(props: ComponentProps<"tfoot">) {
  return <StyledFooter data-slot="table-footer" {...props} />;
}

export function TableRow(props: ComponentProps<"tr">) {
  return <StyledRow data-slot="table-row" {...props} />;
}

export function TableHead(props: ComponentProps<"th">) {
  return <StyledHead data-slot="table-head" {...props} />;
}

export function TableCell(props: ComponentProps<"td">) {
  return <StyledCell data-slot="table-cell" {...props} />;
}

export function TableCaption(props: ComponentProps<"caption">) {
  return <StyledCaption data-slot="table-caption" {...props} />;
}

const checkboxCellStyles = `
  &:has([role="checkbox"]) {
    padding-right: 0;
  }
  & > [role="checkbox"] {
    translate: 0 2px;
  }
`;

const StyledContainer = styled.div`
  position: relative;
  width: 100%;
  overflow-x: auto;
`;

const StyledTable = styled.table`
  width: 100%;
  caption-side: bottom;
  ${theme.type.body}
`;

const StyledHeader = styled.thead`
  & tr {
    border-bottom-width: 1px;
  }
`;

const StyledBody = styled.tbody`
  & tr:last-child {
    border-width: 0;
  }
`;

const StyledFooter = styled.tfoot`
  border-top-width: 1px;
  ${theme.color.sunken.alpha(50).asBg}
  ${theme.type.body.medium}

  & > tr:last-child {
    border-bottom-width: 0;
  }
`;

const StyledRow = styled.tr`
  border-bottom-width: 1px;
  ${theme.motion.transition("colors")}

  ${theme.state.hover(theme.color.sunken.alpha(50).asBg)}
  &:has([aria-expanded="true"]) {
    ${theme.color.sunken.alpha(50).asBg}
  }
  &[data-state="selected"] {
    ${theme.color.sunken.asBg}
  }
`;

const StyledHead = styled.th`
  height: ${theme.size(10)};
  padding-inline: ${theme.size(2)};
  text-align: left;
  vertical-align: middle;
  ${theme.type.body.medium.primary.nowrap}
  ${checkboxCellStyles}
`;

const StyledCell = styled.td`
  padding: ${theme.size(2)};
  vertical-align: middle;
  white-space: nowrap;
  ${checkboxCellStyles}
`;

const StyledCaption = styled.caption`
  margin-top: ${theme.gap.group};
  ${theme.type.body.secondary}
`;
