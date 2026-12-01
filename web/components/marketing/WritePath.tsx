"use client";

import { ArrowRightIcon, DatabaseIcon, ListOrderedIcon, MonitorSmartphoneIcon, ShieldCheckIcon, UsersIcon } from "lucide-react";
import styled, { keyframes } from "styled-components";
import { theme } from "../../ui/theme";
import { Container, Section, SectionHeader } from "./primitives";

const STAGES = [
  { icon: MonitorSmartphoneIcon, title: "Optimistic transaction", text: "Applied to the local replica at once, journaled to IndexedDB, sent with a client tx id." },
  { icon: ShieldCheckIcon, title: "Write rules", text: "Checked before and after the change, with field rules and presets, inside one Postgres transaction." },
  { icon: DatabaseIcon, title: "Rows + outbox", text: "Your rows, their routing groups and any membership changes commit together with one outbox entry." },
  { icon: ListOrderedIcon, title: "Sequencer", text: "Moves committed entries into the gap-free log in commit order. Inline in requests, or as a background loop." },
  { icon: UsersIcon, title: "Projection per viewer", text: "Full rows to readers, id-only deletes to those who just lost access, groups deltas to the promoted and demoted." },
];

export function WritePath() {
  return (
    <Section aria-labelledby="write-path-title" id="write-path">
      <Container>
        <SectionHeader
          id="write-path-title"
          eyebrow="Under the hood"
          title="One write, every replica, exactly once."
          lead="Each write becomes one entry in an ordered log. Clients that lost the connection resume from their last sync id; resent transactions are deduplicated by client id and tx id."
        />
        <Flow>
          {STAGES.map(({ icon: Icon, title, text }, index) => (
            <Stage key={title}>
              <StageIcon aria-hidden>
                <Icon />
              </StageIcon>
              <StageStep>Step {index + 1}</StageStep>
              <StageTitle>{title}</StageTitle>
              <StageText>{text}</StageText>
              {index < STAGES.length - 1 && (
                <Connector aria-hidden>
                  <ArrowRightIcon />
                </Connector>
              )}
            </Stage>
          ))}
        </Flow>
        <Facts>
          <li>
            <strong>No replication slots.</strong> An outbox table, a sequence and advisory locks: works on Neon, branch restores and
            scale-to-zero included.
          </li>
          <li>
            <strong>Revision-checked.</strong> A row is applied only if its revision is newer, so duplicates and reordering converge.
          </li>
          <li>
            <strong>Rebased, not reverted.</strong> Pending local edits replay on top of newer server state, field by field.
          </li>
        </Facts>
      </Container>
    </Section>
  );
}

const travel = keyframes`
  0% { left: 0; opacity: 0; }
  15% { opacity: 1; }
  85% { opacity: 1; }
  100% { left: 100%; opacity: 0; }
`;

const Flow = styled.ol`
  position: relative;
  ${theme.grid.gap("related")}

  ${theme.media.lg} {
    ${theme.grid.columns(5)}

    &::before {
      content: "";
      position: absolute;
      top: ${theme.size(9)};
      left: ${theme.size(10)};
      right: ${theme.size(10)};
      height: 1px;
      background: linear-gradient(90deg, transparent, ${theme.color.brand.alpha(50)}, transparent);
    }
    &::after {
      content: "";
      position: absolute;
      top: calc(${theme.size(9)} - 3px);
      width: 7px;
      height: 7px;
      border-radius: ${theme.radius.full};
      ${theme.color.brand.asBg}
      box-shadow: 0 0 12px ${theme.color.brand};
      animation: ${travel} 3.2s ${theme.motion.easing.standard} infinite;
    }
    ${theme.media.reducedMotion} {
      &::after {
        display: none;
      }
    }
  }
`;

const Stage = styled.li`
  position: relative;
  ${theme.flex.column.gap("tight")}
  ${theme.surface.panel.padding}
  ${theme.color.canvas.asBg}
`;

const StageIcon = styled.span`
  ${theme.flex.center}
  width: ${theme.size(10)};
  height: ${theme.size(10)};
  margin-bottom: ${theme.size(3)};
  border-radius: ${theme.radius.full};
  border: 1px solid ${theme.color.border};
  ${theme.color.canvas.asBg}
  ${theme.color.brand.asColor}
  ${theme.icon.size(theme.size(4.5))}
  position: relative;
  z-index: 1;
`;

const StageStep = styled.span`
  ${theme.type.caption.medium.secondary}
`;

const StageTitle = styled.h3`
  ${theme.type.heading}
`;

const StageText = styled.p`
  ${theme.type.body.secondary.pretty}
`;

const Connector = styled.span`
  display: none;
`;

const Facts = styled.ul`
  ${theme.grid.gap("block")}
  margin-top: ${theme.gap.section};
  ${theme.type.body.secondary}

  ${theme.media.md} {
    ${theme.grid.columns(3)}
  }

  strong {
    ${theme.color.text.asColor}
    font-weight: 600;
  }
`;
