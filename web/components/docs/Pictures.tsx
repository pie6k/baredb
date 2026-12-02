"use client";

import {
  ArrowDownIcon,
  ArrowLeftRightIcon,
  ArrowRightIcon,
  ArrowUpDownIcon,
  CheckIcon,
  DatabaseIcon,
  HardDriveIcon,
  LaptopIcon,
  LayoutListIcon,
  LockIcon,
  ServerIcon,
  SmartphoneIcon,
  XIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import styled from "styled-components";
import { theme } from "../../ui/theme";

/** Small diagrams for the "How it works" page, one per idea. */
export function Picture({ n }: { n: 1 | 2 | 3 | 4 | 5 }) {
  return <Frame data-slot="picture">{pictures()[n]}</Frame>;
}

/** The mental model on one line: the UI talks to the replica, the replica syncs with the server. */
export function ReplicaPicture() {
  return (
    <Frame data-slot="picture">
      <Stack>
        <Device>
          <DeviceLabel>
            <LaptopIcon /> This device
          </DeviceLabel>
          <Row>
            <Node data-kind="device">
              <LayoutListIcon />
              <strong>Your components</strong>
              <small>read and write</small>
            </Node>
            <LabeledArrow>
              <ArrowLeftRightIcon />
              <small>instant</small>
            </LabeledArrow>
            <Node data-kind="device">
              <HardDriveIcon />
              <strong>The local replica</strong>
              <small>the rows this user may read</small>
            </Node>
          </Row>
        </Device>
        <LabeledArrow data-direction="vertical">
          <ArrowUpDownIcon />
          <small>sync, in the background</small>
        </LabeledArrow>
        <Row>
          <Node>
            <ServerIcon />
            <strong>Your server</strong>
            <small>checks every write against your rules</small>
          </Node>
          <Arrow>
            <ArrowRightIcon />
          </Arrow>
          <Node>
            <DatabaseIcon />
            <strong>Postgres</strong>
            <small>the final word</small>
          </Node>
        </Row>
      </Stack>
    </Frame>
  );
}

const pictures = (): Record<1 | 2 | 3 | 4 | 5, ReactNode> => ({
  1: (
    <Row>
      <Node>
        <DatabaseIcon />
        <strong>Your Postgres</strong>
        <small>all the data</small>
      </Node>
      <Arrow>
        <ArrowRightIcon />
      </Arrow>
      <Column>
        <Node data-kind="device">
          <LaptopIcon />
          <strong>Alice&rsquo;s browser</strong>
          <small>a copy of what Alice may see</small>
        </Node>
        <Node data-kind="device">
          <SmartphoneIcon />
          <strong>Bob&rsquo;s phone</strong>
          <small>a copy of what Bob may see</small>
        </Node>
      </Column>
    </Row>
  ),
  2: (
    <Compare>
      <Lane>
        <LaneTitle>Usual app</LaneTitle>
        <Step>Component asks for data</Step>
        <Down />
        <Step data-kind="slow">Request to the server · 50–500 ms</Step>
        <Down />
        <Step>Spinner, then data</Step>
      </Lane>
      <Lane data-kind="good">
        <LaneTitle>With clientdb</LaneTitle>
        <Step>Component asks for data</Step>
        <Down />
        <Step data-kind="fast">Read from the copy in memory · under 1 ms</Step>
        <Down />
        <Step>Data, right away</Step>
      </Lane>
    </Compare>
  ),
  3: (
    <Row>
      <Node data-kind="device">
        <LaptopIcon />
        <strong>You rename an issue</strong>
        <small>the screen updates now</small>
      </Node>
      <Arrow>
        <ArrowRightIcon />
      </Arrow>
      <Node>
        <ServerIcon />
        <strong>Your server checks it</strong>
        <small>against permissions.ts</small>
      </Node>
      <Arrow>
        <ArrowRightIcon />
      </Arrow>
      <Column>
        <Result data-ok>
          <CheckIcon /> Allowed: saved to Postgres
        </Result>
        <Result>
          <XIcon /> Refused: your screen undoes it
        </Result>
      </Column>
    </Row>
  ),
  4: (
    <Row>
      <Node>
        <DatabaseIcon />
        <strong>A change is saved</strong>
        <small>by anyone, on any device</small>
      </Node>
      <Arrow>
        <ArrowRightIcon />
      </Arrow>
      <Column>
        <Node data-kind="device">
          <LaptopIcon />
          <strong>Every open tab</strong>
          <small>of people who may see it</small>
        </Node>
        <Node data-kind="device">
          <SmartphoneIcon />
          <strong>Devices that were offline</strong>
          <small>catch up when they reconnect</small>
        </Node>
      </Column>
    </Row>
  ),
  5: (
    <Row>
      <Node>
        <LockIcon />
        <strong>Bob becomes an admin</strong>
        <small>a row in your database changes</small>
      </Node>
      <Arrow>
        <ArrowRightIcon />
      </Arrow>
      <Column>
        <Result data-ok>
          <CheckIcon /> Admin-only issues appear on Bob&rsquo;s devices
        </Result>
        <Result>
          <XIcon /> Demote him later: they disappear again
        </Result>
      </Column>
    </Row>
  ),
});

const Frame = styled.div`
  margin-block: ${theme.size(6)};
  padding: ${theme.size(6)};
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.xl};
  ${theme.color.sunken.alpha(40).asBg}
  overflow-x: auto;
`;

const Row = styled.div`
  ${theme.flex.alignCenter.justifyCenter.gap("related")}
  min-width: fit-content;
`;

const Column = styled.div`
  ${theme.flex.column.gap("inline")}
`;

const Node = styled.div`
  ${theme.flex.column.alignCenter.gap("tight")}
  min-width: ${theme.size(36)};
  padding: ${theme.size(3)} ${theme.size(4)};
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.lg};
  ${theme.color.canvas.asBg}
  text-align: center;
  ${theme.type.body}

  & > svg {
    width: ${theme.size(5)};
    height: ${theme.size(5)};
    ${theme.color.textSecondary.asColor}
  }
  &[data-kind="device"] > svg {
    ${theme.color.brand.asColor}
  }
  strong {
    font-weight: 600;
  }
  small {
    ${theme.type.caption.secondary}
  }
`;

const Arrow = styled.span`
  flex-shrink: 0;
  ${theme.color.textSecondary.asColor}
  ${theme.icon.size(theme.size(5))}
`;

const Stack = styled.div`
  ${theme.flex.column.alignCenter.gap("inline")}
  min-width: fit-content;
`;

const Device = styled.div`
  ${theme.flex.column.alignCenter.gap("inline")}
  padding: ${theme.size(3)};
  border: 1px dashed ${theme.color.brand.alpha(50)};
  border-radius: ${theme.radius.xl};
`;

const DeviceLabel = styled.span`
  ${theme.flex.alignCenter.gap("tight")}
  ${theme.type.caption.secondary}
  ${theme.icon.size(theme.size(3.5))}
  ${theme.icon.color(theme.color.brand)}
`;

const LabeledArrow = styled.span`
  ${theme.flex.column.alignCenter.gap("tight")}
  flex-shrink: 0;
  max-width: ${theme.size(24)};
  text-align: center;
  ${theme.color.textSecondary.asColor}
  ${theme.icon.size(theme.size(5))}
  small {
    ${theme.type.caption.secondary}
  }
  &[data-direction="vertical"] {
    flex-direction: row;
    max-width: none;
  }
`;

const Result = styled.div`
  ${theme.flex.alignCenter.gap("inline")}
  padding: ${theme.size(2.5)} ${theme.size(3.5)};
  border-radius: ${theme.radius.lg};
  border: 1px solid ${theme.color.danger.alpha(30)};
  ${theme.color.canvas.asBg}
  ${theme.type.body}
  ${theme.icon.size(theme.size(4))}
  ${theme.icon.color(theme.color.danger)}

  &[data-ok] {
    border-color: ${theme.color.success.alpha(40)};
    ${theme.icon.color(theme.color.success)}
  }
`;

const Compare = styled.div`
  ${theme.grid.columns(2).gap("block")}
`;

const Lane = styled.div`
  ${theme.flex.column.alignCenter.gap("tight")}
`;

const LaneTitle = styled.p`
  ${theme.type.body.semibold}
  margin-bottom: ${theme.size(1)};
  [data-kind="good"] > & {
    ${theme.color.brand.asColor}
  }
`;

const Step = styled.div`
  width: 100%;
  padding: ${theme.size(2.5)} ${theme.size(3)};
  border-radius: ${theme.radius.md};
  border: 1px solid ${theme.color.border};
  ${theme.color.canvas.asBg}
  ${theme.type.body.center}

  &[data-kind="slow"] {
    border-color: ${theme.color.warning.alpha(50)};
  }
  &[data-kind="fast"] {
    border-color: ${theme.color.success.alpha(50)};
  }
`;

function Down() {
  return (
    <DownArrow aria-hidden>
      <ArrowDownIcon />
    </DownArrow>
  );
}

const DownArrow = styled.span`
  ${theme.color.textSecondary.asColor}
  ${theme.icon.size(theme.size(4))}
`;
