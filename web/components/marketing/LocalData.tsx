"use client";

import { ArrowRightIcon, CheckIcon, DatabaseIcon, LaptopIcon, MessageSquareIcon } from "lucide-react";
import type { ReactNode } from "react";
import styled, { keyframes } from "styled-components";
import { theme } from "../../ui/theme";
import { CodeFiles } from "./CodeTabs";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

const STORY: { title: string; text: string; picture: ReactNode }[] = [
  {
    title: "Load everything once",
    text: "When Maya opens the app, her device downloads every project and todo she may see, and saves them. Next time it starts from that copy, and only fetches what changed.",
    picture: <LoadPicture />,
  },
  {
    title: "It usually fits",
    text: "A team's tasks, a company's customers, a project's issues: thousands of rows, not billions. Even 100,000 rows take only about 17 MB in the browser.",
    picture: <FitPicture />,
  },
  {
    title: "Then everything is instant",
    text: "Reading data is a plain function call, and a change shows on screen in the same frame. No loading states, no await.",
    picture: <InstantPicture />,
  },
  {
    title: "Too big? Load it in parts",
    text: "Some data is too much to send up front, like the comments on every todo. Leave the model lazy, and each todo's comments load the first time they're needed.",
    picture: <PartialPicture />,
  },
];

export function LocalData({ snippets }: { snippets: HighlightedSnippets }) {
  return (
    <Section aria-labelledby="local-title" id="local-data">
      <Container>
        <SectionHeader
          id="local-title"
          eyebrow="Local data"
          title="All accessible data, preloaded at once."
          lead="This is why apps built with clientdb feel instant. Here's the idea in four steps."
        />
        <Story>
          {STORY.map((step) => (
            <Card key={step.title}>
              <Picture aria-hidden>{step.picture}</Picture>
              <CardCopy>
                <CardTitle>{step.title}</CardTitle>
                <CardText>{step.text}</CardText>
              </CardCopy>
            </Card>
          ))}
        </Story>
        <InCode>In code</InCode>
        <CodeFiles
          snippets={snippets}
          files={["localSchema", "localClient", "localWrites", "localCommentsLive", "localCommentsUseLive"]}
        />
      </Container>
    </Section>
  );
}

function LoadPicture() {
  return (
    <LoadRow>
      <Box>
        <DatabaseIcon />
        <Rows>
          {[1, 0, 1, 1, 0, 1].map((mine, i) => (
            <RowLine key={i} data-mine={mine || undefined} />
          ))}
        </Rows>
      </Box>
      <Arrow>
        <ArrowRightIcon />
      </Arrow>
      <Box data-device>
        <LaptopIcon />
        <Rows>
          {[0, 1, 2, 3].map((i) => (
            <RowLine key={i} data-mine data-arrive style={{ animationDelay: `${i * 180}ms` }} />
          ))}
        </Rows>
      </Box>
    </LoadRow>
  );
}

function FitPicture() {
  return (
    <Fit>
      <FitNumber>100,000 rows</FitNumber>
      <Meter>
        <MeterFill />
      </Meter>
      <FitLabel>≈ 17 MB of memory</FitLabel>
    </Fit>
  );
}

function InstantPicture() {
  return (
    <Instant>
      {["Plan the launch", "Order T-shirts"].map((title, i) => (
        <InstantRow key={title} data-done={i === 0 || undefined}>
          <Tick>{i === 0 && <CheckIcon />}</Tick>
          <span>{title}</span>
          {i === 0 && <Ms>0 ms</Ms>}
        </InstantRow>
      ))}
    </Instant>
  );
}

function PartialPicture() {
  return (
    <Partial>
      <InstantRow>
        <MessageSquareIcon />
        <span>Plan the launch</span>
      </InstantRow>
      <Comments>
        <Skeleton style={{ width: "80%" }} />
        <Skeleton style={{ width: "55%" }} />
        <LoadingText>Loading comments…</LoadingText>
      </Comments>
    </Partial>
  );
}

const arrive = keyframes`
  0%, 15% { opacity: 0; transform: translateX(-6px); }
  35%, 100% { opacity: 1; transform: none; }
`;

const fill = keyframes`
  from { width: 0; }
  to { width: 22%; }
`;

const shimmer = keyframes`
  0%, 100% { opacity: 0.45; }
  50% { opacity: 1; }
`;

const Story = styled.ol`
  ${theme.grid.gap("related")}
  ${theme.media.sm} {
    ${theme.grid.columns(2)}
  }
  ${theme.media.xl} {
    ${theme.grid.columns(4)}
  }
`;

const Card = styled.li`
  ${theme.flex.column}
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.xl};
  ${theme.color.canvas.asBg}
  overflow: hidden;
`;

const Picture = styled.div`
  ${theme.flex.center}
  height: ${theme.size(36)};
  padding: ${theme.size(4)};
  border-bottom: 1px solid ${theme.color.border};
  ${theme.color.sunken.alpha(40).asBg}
`;

const CardCopy = styled.div`
  ${theme.flex.column.gap("inline")}
  padding: ${theme.size(5)};
`;

const CardTitle = styled.h3`
  ${theme.type.heading}
`;

const CardText = styled.p`
  ${theme.type.body.secondary.pretty}
`;

const InCode = styled.h3`
  margin: ${theme.gap.section} 0 ${theme.gap.related};
  ${theme.type.title}
`;

const LoadRow = styled.div`
  ${theme.flex.alignCenter.gap("related")}
`;

const Box = styled.div`
  ${theme.flex.column.alignCenter.gap("inline")}
  padding: ${theme.size(2.5)};
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.lg};
  ${theme.color.canvas.asBg}
  ${theme.icon.size(theme.size(4))}
  ${theme.icon.color(theme.color.textSecondary)}

  &[data-device] {
    border-color: ${theme.color.brand.alpha(40)};
    ${theme.icon.color(theme.color.brand)}
  }
`;

const Rows = styled.div`
  ${theme.flex.column.gap("tight")}
  width: ${theme.size(16)};
`;

const RowLine = styled.span`
  height: ${theme.size(1.5)};
  border-radius: ${theme.radius.full};
  ${theme.color.border.asBg}

  &[data-mine] {
    ${theme.color.brand.alpha(60).asBg}
  }
  &[data-arrive] {
    animation: ${arrive} 3s ${theme.motion.easing.out} infinite;
  }
`;

const Arrow = styled.span`
  ${theme.icon.size(theme.size(4))}
  ${theme.icon.color(theme.color.textSecondary)}
`;

const Fit = styled.div`
  ${theme.flex.column.gap("inline")}
  width: 100%;
  max-width: ${theme.size(48)};
`;

const FitNumber = styled.span`
  ${theme.type.heading.tabular}
`;

const Meter = styled.div`
  height: ${theme.size(2)};
  border-radius: ${theme.radius.full};
  ${theme.color.border.asBg}
  overflow: hidden;
`;

const MeterFill = styled.div`
  height: 100%;
  width: 22%;
  border-radius: inherit;
  ${theme.color.brand.asBg}
  animation: ${fill} 1.2s ${theme.motion.easing.out};
`;

const FitLabel = styled.span`
  ${theme.type.caption.secondary}
`;

const Instant = styled.div`
  ${theme.flex.column.gap("tight")}
  width: 100%;
  max-width: ${theme.size(56)};
`;

const InstantRow = styled.div`
  ${theme.flex.alignCenter.gap("inline")}
  padding: ${theme.size(1.5)} ${theme.size(2.5)};
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.md};
  ${theme.color.canvas.asBg}
  ${theme.type.caption}
  ${theme.icon.size(theme.size(3.5))}
  ${theme.icon.color(theme.color.textSecondary)}

  span {
    margin-right: auto;
  }
  &[data-done] span {
    text-decoration: line-through;
    ${theme.color.textSecondary.asColor}
  }
`;

const Tick = styled.i`
  ${theme.flex.center}
  width: ${theme.size(3.5)};
  height: ${theme.size(3.5)};
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.sm};
  ${theme.icon.size(theme.size(2.5))}

  [data-done] > & {
    border-color: transparent;
    ${theme.color.brand.asSurface}
  }
`;

const Ms = styled.b`
  ${theme.type.caption.mono.semibold}
  ${theme.color.success.asColor}
`;

const Partial = styled.div`
  ${theme.flex.column.gap("tight")}
  width: 100%;
  max-width: ${theme.size(56)};
`;

const Comments = styled.div`
  ${theme.flex.column.gap("tight")}
  margin-left: ${theme.size(4)};
  padding: ${theme.size(2)} ${theme.size(2.5)};
  border-left: 2px solid ${theme.color.brand.alpha(40)};
`;

const Skeleton = styled.span`
  height: ${theme.size(1.5)};
  border-radius: ${theme.radius.full};
  ${theme.color.border.asBg}
  animation: ${shimmer} 1.4s ease-in-out infinite;
`;

const LoadingText = styled.span`
  ${theme.type.caption.secondary}
`;
