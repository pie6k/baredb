"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { BREAKPOINTS } from "../../ui/theme/values/scales";
import { TodosPreview } from "../demos/TodosPreview";
import { HEADER_HEIGHT } from "../SiteHeader";
import { CodeFiles, SnippetTabs } from "./CodeTabs";
import { Container, Section, SectionHeader } from "./primitives";
import type { HighlightedSnippets } from "./snippets";

interface Step {
  title: string;
  text: string;
  panel: (snippets: HighlightedSnippets) => ReactNode;
}

const STEPS: Step[] = [
  {
    title: "Data schema",
    text: "Start from the Prisma schema you already have, or write one in TypeScript. It types everything that follows: queries, permissions and components.",
    panel: (s) => (
      <SnippetTabs
        label="Schema source"
        snippets={s}
        tabs={[
          { id: "prisma", label: "Prisma + generator", badge: "Recommended", files: ["schemaPrisma", "schemaFromPrisma"] },
          { id: "raw", label: "Raw schema", files: ["schemaTs"] },
        ]}
      />
    ),
  },
  {
    title: "Permissions",
    text: "A small rules file per model says who can see and change what. The rules run on your server, and each user's device only ever receives the rows they allow.",
    panel: (s) => <CodeFiles files={["permissionsBase", "permissionsTodo", "permissionsIndex"]} snippets={s} />,
  },
  {
    title: "Server endpoint",
    text: "A single route serves every read and write, for every model. It runs inside your Next.js app or any Node.js server, on the Postgres you already use.",
    panel: (s) => <CodeFiles files={["route"]} snippets={s} />,
  },
  {
    title: "Client",
    text: "The data is already on the device, so reading it is a plain function call: no fetching and no loading state. A change shows immediately and is saved in the background.",
    panel: (s) => (
      <SnippetTabs
        label="Client code or preview"
        snippets={s}
        tabs={[
          { id: "code", label: "Code", files: ["clientLive", "clientUseLive", "clientSync"] },
          { id: "preview", label: "Preview", content: <TodosPreview /> },
        ]}
      />
    ),
  },
];

/** Opacity of a step by how far it has travelled through the viewport: 0.3 at the edges, 1 from 20% to 80%. */
function opacityFor(progress: number) {
  const p = Math.min(1, Math.max(0, progress));
  if (p < 0.2) return 0.3 + 0.7 * (p / 0.2);
  if (p > 0.8) return 0.3 + 0.7 * ((1 - p) / 0.2);
  return 1;
}

export function HowItWorks({ snippets }: { snippets: HighlightedSnippets }) {
  const [active, setActive] = useState(0);
  const stepRefs = useRef<(HTMLLIElement | null)[]>([]);

  useEffect(() => {
    const wide = window.matchMedia(`(width >= ${BREAKPOINTS.lg})`);
    let frame = 0;
    const update = () => {
      frame = 0;
      const viewport = window.innerHeight;
      let closest = 0;
      let closestDistance = Infinity;
      stepRefs.current.forEach((element, index) => {
        if (!element) return;
        const rect = element.getBoundingClientRect();
        element.style.opacity = wide.matches ? String(opacityFor((viewport - rect.top) / (viewport + rect.height))) : "";
        const distance = Math.abs(rect.top + rect.height / 2 - viewport / 2);
        if (distance < closestDistance) {
          closestDistance = distance;
          closest = index;
        }
      });
      setActive(closest);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    wide.addEventListener("change", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      wide.removeEventListener("change", schedule);
    };
  }, []);

  return (
    <Section aria-labelledby="how-title" id="how-it-works">
      <Container>
        <SectionHeader
          id="how-title"
          eyebrow="Four files, database to UI"
          title="How it works"
          lead="Describe your data, say who may see it, add one endpoint, and use it in your components."
        />
        <Layout>
          <Steps>
            {STEPS.map((step, index) => (
              <StepItem
                key={step.title}
                ref={(element) => {
                  stepRefs.current[index] = element;
                }}
              >
                <StepCopy>
                  <StepNumber aria-hidden>{index + 1}</StepNumber>
                  <StepTitle>{step.title}</StepTitle>
                  <StepText>{step.text}</StepText>
                </StepCopy>
                <InlinePanel>{step.panel(snippets)}</InlinePanel>
              </StepItem>
            ))}
          </Steps>
          <Sticky>
            {STEPS.map((step, index) => (
              <StickyPanel key={step.title} data-active={index === active || undefined} inert={index !== active}>
                {step.panel(snippets)}
              </StickyPanel>
            ))}
          </Sticky>
        </Layout>
      </Container>
    </Section>
  );
}

const VIEWPORT = `calc(100vh - ${HEADER_HEIGHT})`;

const Layout = styled.div`
  ${theme.media.lg} {
    ${theme.grid.columns("minmax(0, 0.65fr) minmax(0, 1.35fr)").gap("section")}
  }
`;

const Steps = styled.ol`
  ${theme.flex.column.gap("section")}

  ${theme.media.lg} {
    gap: 0;
  }
`;

const StepItem = styled.li`
  ${theme.flex.column.gap("block")}

  ${theme.media.lg} {
    min-height: ${VIEWPORT};
    justify-content: center;
  }
`;

const StepCopy = styled.div`
  ${theme.flex.column.gap("inline")}
`;

const StepNumber = styled.span`
  ${theme.flex.center}
  width: ${theme.size(8)};
  height: ${theme.size(8)};
  border-radius: ${theme.radius.full};
  ${theme.color.brandTint.asBg}
  ${theme.color.brand.asColor}
  ${theme.type.body.semibold}
`;

const StepTitle = styled.h3`
  ${theme.type.title}
`;

const StepText = styled.p`
  ${theme.type.bodyLarge.secondary.pretty}
`;

const InlinePanel = styled.div`
  min-width: 0;

  ${theme.media.lg} {
    display: none;
  }
`;

const Sticky = styled.div`
  display: none;

  ${theme.media.lg} {
    display: grid;
    align-items: center;
    position: sticky;
    top: ${HEADER_HEIGHT};
    height: ${VIEWPORT};
  }
`;

const StickyPanel = styled.div`
  grid-area: 1 / 1;
  min-width: 0;
  opacity: 0;
  transform: translateY(${theme.size(2)});
  ${theme.motion.transition("opacity, transform")}
  pointer-events: none;

  &[data-active] {
    opacity: 1;
    transform: none;
    pointer-events: auto;
  }

  [data-slot="code-body"] {
    max-height: calc((100vh - ${HEADER_HEIGHT}) * 0.7);
    overflow-y: auto;
  }
`;
