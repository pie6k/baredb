"use client";

import { BanIcon, EyeIcon, EyeOffIcon, LockIcon, RotateCcwIcon, ShieldIcon, ShieldOffIcon } from "lucide-react";
import { useState } from "react";
import styled, { keyframes } from "styled-components";
import { Badge } from "../../ui/components/Badge";
import { Button } from "../../ui/components/Button";
import { theme } from "../../ui/theme";
import { Container, Section, SectionHeader } from "./primitives";

type Viewer = "alice" | "bob";
type Role = "member" | "admin";
type Tone = "add" | "remove" | "update" | "none" | "refused";

interface Issue {
  id: string;
  title: string;
  hidden: boolean;
}

interface Received {
  tone: Tone;
  text: string;
}

interface Event {
  id: number;
  what: string;
  received: Record<Viewer, Received>;
}

interface State {
  bobRole: Role;
  issues: Issue[];
  event: Event;
}

const NAMES: Record<Viewer, string> = { alice: "Alice", bob: "Bob" };

const INITIAL: State = {
  bobRole: "member",
  issues: [
    { id: "1", title: "Fix the login redirect", hidden: false },
    { id: "2", title: "Salary bands for Q3", hidden: true },
    { id: "3", title: "Ship the new onboarding", hidden: false },
  ],
  event: {
    id: 0,
    what: "Both open the app. Each device downloads only the issues its user may see.",
    received: {
      alice: { tone: "add", text: "3 issues" },
      bob: { tone: "add", text: "2 issues (the hidden one stays on the server)" },
    },
  },
};

function canSee(viewer: Viewer, bobRole: Role, issue: Issue) {
  return !issue.hidden || viewer === "alice" || bobRole === "admin";
}

function describe(viewer: Viewer, before: Issue, after: Issue, bobRole: Role): Received {
  const had = canSee(viewer, bobRole, before);
  const has = canSee(viewer, bobRole, after);
  if (had && has) return { tone: "update", text: `the change to “${after.title}”` };
  if (has) return { tone: "add", text: `“${after.title}”, which they can now see` };
  if (had) return { tone: "remove", text: `a note to remove “${after.title}”, without its content` };
  return { tone: "none", text: "nothing: they can't see this issue" };
}

export function Playground() {
  const [state, setState] = useState(INITIAL);
  const { bobRole, issues, event } = state;

  const record = (next: Partial<State>, what: string, received: Record<Viewer, Received>) =>
    setState((current) => ({ ...current, ...next, event: { id: current.event.id + 1, what, received } }));

  const toggleRole = () => {
    const role: Role = bobRole === "admin" ? "member" : "admin";
    const hidden = issues.filter((i) => i.hidden);
    const titles = hidden.map((i) => `“${i.title}”`).join(", ") || "no hidden issues";
    record(
      { bobRole: role },
      role === "admin" ? "Alice makes Bob an admin." : "Alice makes Bob a regular member again.",
      {
        alice: { tone: "update", text: "Bob's new role" },
        bob:
          role === "admin"
            ? { tone: "add", text: `his new role, and the issues admins can see: ${titles}` }
            : { tone: "remove", text: `his new role; his device removes ${titles}` },
      },
    );
  };

  const toggleHidden = (issue: Issue) => {
    const after = { ...issue, hidden: !issue.hidden };
    record(
      { issues: issues.map((i) => (i.id === issue.id ? after : i)) },
      `Alice ${after.hidden ? "hides" : "unhides"} “${issue.title}”.`,
      { alice: describe("alice", issue, after, bobRole), bob: describe("bob", issue, after, bobRole) },
    );
  };

  const bobHides = () => {
    const issue = issues.find((i) => !i.hidden && i.id === "3") ?? issues.find((i) => !i.hidden);
    if (!issue) return;
    if (bobRole === "admin") return toggleHidden(issue);
    record({}, `Bob tries to hide “${issue.title}”.`, {
      alice: { tone: "none", text: "nothing: the change was never saved" },
      bob: { tone: "refused", text: "a refusal (only admins may hide issues). His screen undoes the change." },
    });
  };

  const shownIssue = issues.find((i) => i.id === "3")!;

  return (
    <Section aria-labelledby="permissions-title" id="permissions">
      <Container>
        <SectionHeader
          id="permissions-title"
          eyebrow="Permissions"
          title="Everyone sees exactly what they're allowed to."
          lead="Data lives on people's devices, so who-sees-what has to be right every time, including when it changes. You write the rule once; clientdb sends each device what it may see, and removes what it no longer may."
        />
        <RuleCard>
          <LockIcon aria-hidden />
          <span>
            The rule in this demo: <strong>hidden issues are only visible to admins.</strong>
          </span>
          <RuleCode>read: (i) =&gt; or(and(not(i.hidden), isMember(i.team)), and(i.hidden, isAdmin(i.team)))</RuleCode>
        </RuleCard>
        <Board>
          <Screen viewer="alice" role="admin" state={state} />
          <Controls>
            <ControlsTitle>Change something</ControlsTitle>
            <ControlRow>
              <span>
                Bob is a <RoleBadge data-role={bobRole}>{bobRole}</RoleBadge>
              </span>
              <Button size="xs" variant="outline" onClick={toggleRole}>
                {bobRole === "admin" ? <ShieldOffIcon /> : <ShieldIcon />}
                {bobRole === "admin" ? "Make member" : "Make admin"}
              </Button>
            </ControlRow>
            {issues.map((issue) => (
              <ControlRow key={issue.id}>
                <IssueName>
                  {issue.hidden ? <EyeOffIcon aria-label="hidden" /> : <EyeIcon aria-label="visible" />}
                  {issue.title}
                </IssueName>
                <Button size="xs" variant="outline" onClick={() => toggleHidden(issue)}>
                  {issue.hidden ? "Unhide" : "Hide"}
                </Button>
              </ControlRow>
            ))}
            <Button size="xs" variant="secondary" onClick={bobHides} disabled={shownIssue.hidden}>
              <BanIcon /> Let Bob try to hide “{shownIssue.title}”
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setState(INITIAL)}>
              <RotateCcwIcon /> Start over
            </Button>
          </Controls>
          <Screen viewer="bob" role={bobRole} state={state} />
        </Board>
        <Explanation key={event.id} aria-live="polite">
          <What>{event.what}</What>
          <Received>
            {(["alice", "bob"] as const).map((viewer) => (
              <li key={viewer} data-tone={event.received[viewer].tone}>
                <strong>{NAMES[viewer]}&rsquo;s device received</strong> {event.received[viewer].text}
              </li>
            ))}
          </Received>
        </Explanation>
      </Container>
    </Section>
  );
}

function Screen({ viewer, role, state }: { viewer: Viewer; role: Role; state: State }) {
  const visible = state.issues.filter((issue) => canSee(viewer, state.bobRole, issue));
  return (
    <ScreenFrame role="region" aria-label={`${NAMES[viewer]}’s screen`} data-viewer={viewer}>
      <ScreenBar>
        <Avatar aria-hidden>{NAMES[viewer][0]}</Avatar>
        <span>
          <ScreenTitle>{NAMES[viewer]}&rsquo;s screen</ScreenTitle>
          <RoleBadge data-role={role}>{role}</RoleBadge>
        </span>
      </ScreenBar>
      <IssueList>
        {visible.map((issue) => (
          <IssueItem key={`${issue.id}-${issue.hidden}`}>
            {issue.hidden ? <EyeOffIcon aria-label="hidden" /> : <EyeIcon aria-label="visible" />}
            <span>{issue.title}</span>
          </IssueItem>
        ))}
        {visible.length === 0 && <Empty>No issues</Empty>}
      </IssueList>
    </ScreenFrame>
  );
}

const flash = keyframes`
  from { background-color: var(--flash); }
  to { background-color: transparent; }
`;

const fadeIn = keyframes`
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: none; }
`;

const RuleCard = styled.div`
  ${theme.flex.wrap.alignCenter.justifyCenter.gap("inline")}
  max-width: ${theme.size(200)};
  margin: 0 auto ${theme.gap.block};
  ${theme.type.body.secondary.center}
  ${theme.icon.size(theme.size(4))}
  ${theme.icon.color(theme.color.brand)}

  strong {
    ${theme.color.text.asColor}
    font-weight: 600;
  }
`;

const RuleCode = styled.code`
  flex-basis: 100%;
  ${theme.type.caption.mono.secondary}
  overflow-wrap: anywhere;
`;

const Board = styled.div`
  ${theme.grid.gap("related")}

  ${theme.media.lg} {
    ${theme.grid.columns("minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)").alignStart}
  }
`;

const ScreenFrame = styled.div`
  ${theme.flex.column}
  min-width: 0;
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.xl};
  ${theme.color.canvas.asBg}
  ${theme.elevation.raised}
  overflow: hidden;
`;

const ScreenBar = styled.div`
  ${theme.flex.alignCenter.gap("related")}
  padding: ${theme.size(3)} ${theme.size(4)};
  border-bottom: 1px solid ${theme.color.border};
  ${theme.color.sunken.alpha(40).asBg}
`;

const Avatar = styled.span`
  ${theme.flex.center}
  width: ${theme.size(8)};
  height: ${theme.size(8)};
  border-radius: ${theme.radius.full};
  ${theme.color.brand.asSurface}
  ${theme.type.body.semibold}
  [data-viewer="bob"] & {
    ${theme.color.accent.asSurface}
  }
`;

const ScreenTitle = styled.span`
  ${theme.type.body.medium}
  margin-right: ${theme.size(2)};
`;

const RoleBadge = styled(Badge).attrs({ variant: "outline" })`
  &[data-role="admin"] {
    border-color: ${theme.color.brand.alpha(40)};
    ${theme.color.brand.asColor}
  }
`;

const IssueList = styled.ul`
  ${theme.flex.column.gap("tight")}
  padding: ${theme.size(3)};
  min-height: ${theme.size(36)};
`;

const IssueItem = styled.li`
  ${theme.flex.alignCenter.gap("inline")}
  padding: ${theme.size(2)} ${theme.size(2.5)};
  border-radius: ${theme.radius.md};
  border: 1px solid ${theme.color.border};
  ${theme.type.body}
  ${theme.icon.size(theme.size(3.5))}
  ${theme.icon.color(theme.color.textSecondary)}
  --flash: ${theme.color.brand.alpha(18)};
  animation: ${flash} 1.2s ${theme.motion.easing.out};

  span {
    ${theme.type.body.ellipsis}
  }
`;

const Empty = styled.li`
  ${theme.type.body.secondary}
  padding: ${theme.size(2)};
`;

const Controls = styled.div`
  ${theme.flex.column.gap("inline")}
  ${theme.surface.panel.padding}
  ${theme.color.sunken.alpha(50).asBg}
`;

const ControlsTitle = styled.p`
  ${theme.type.caption.medium.uppercase.tracking("wide")}
  ${theme.color.textSecondary.asColor}
`;

const ControlRow = styled.div`
  ${theme.flex.alignCenter.justifyBetween.gap("inline")}
  ${theme.type.body}
  padding-block: ${theme.size(1)};
`;

const IssueName = styled.span`
  ${theme.flex.alignCenter.gap("inline")}
  min-width: 0;
  ${theme.icon.size(theme.size(3.5))}
  ${theme.icon.color(theme.color.textSecondary)}
`;

const Explanation = styled.div`
  ${theme.flex.column.gap("inline")}
  max-width: ${theme.size(200)};
  margin: ${theme.gap.block} auto 0;
  padding: ${theme.size(4)} ${theme.size(5)};
  border-radius: ${theme.radius.lg};
  ${theme.color.brandTint.asBg}
  animation: ${fadeIn} 300ms ${theme.motion.easing.out};
`;

const What = styled.p`
  ${theme.type.bodyLarge.medium}
`;

const Received = styled.ul`
  ${theme.flex.column.gap("tight")}
  ${theme.type.body.secondary}

  li {
    padding-left: ${theme.size(3)};
    border-left: 2px solid ${theme.color.border};
  }
  li[data-tone="add"] {
    border-left-color: ${theme.color.success};
  }
  li[data-tone="update"] {
    border-left-color: ${theme.color.brand};
  }
  li[data-tone="remove"],
  li[data-tone="refused"] {
    border-left-color: ${theme.color.danger};
  }
  strong {
    ${theme.color.text.asColor}
    font-weight: 500;
  }
`;
