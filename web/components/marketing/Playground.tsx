"use client";

import { LockIcon, ShieldIcon } from "lucide-react";
import { useState } from "react";
import styled from "styled-components";
import { Badge } from "../../ui/components/Badge";
import { theme } from "../../ui/theme";
import { Container, Section, SectionHeader } from "./primitives";

type Role = "member" | "admin";

const TODOS = [
  { id: "1", title: "Plan the launch event", private: false },
  { id: "2", title: "Negotiate the venue contract", private: true },
  { id: "3", title: "Order the team T-shirts", private: false },
  { id: "4", title: "Salary bands for next year", private: true },
  { id: "5", title: "Send the invitations", private: false },
];

export function Playground() {
  const [role, setRole] = useState<Role>("member");

  return (
    <Section aria-labelledby="permissions-title" id="permissions">
      <Container>
        <SectionHeader
          id="permissions-title"
          eyebrow="Permissions"
          title="Everyone sees exactly what they're allowed to."
          lead="Each person's device only receives what your rules allow. When their access changes, the right items appear or disappear on their screen, with no reload."
        />
        <Rule>
          <LockIcon aria-hidden />
          <span>
            The rule in this demo: <strong>private todos are only visible to their author and to admins.</strong>
          </span>
          <RuleCode>read: (todo, $) =&gt; $.anyOf(&#123; shared: [todo.isPrivate.is(false), isMember(todo.project)], author: todo.authorId.is($.viewer.id), admin: isAdmin(todo.project) &#125;)</RuleCode>
        </Rule>
        <Board>
          <Panel role="region" aria-label="Admin">
            <PanelBar>
              <ShieldIcon aria-hidden />
              <PanelTitle>Admin</PanelTitle>
            </PanelBar>
            <PanelBody>
              <Label>Project members</Label>
              <Member>
                <Avatar aria-hidden data-person="maya">
                  M
                </Avatar>
                <MemberName>Maya</MemberName>
                <Segmented role="radiogroup" aria-label="Maya's role">
                  {(["member", "admin"] as const).map((option) => (
                    <Segment
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={role === option}
                      data-active={role === option || undefined}
                      onClick={() => setRole(option)}
                    >
                      {option === "member" ? "Member" : "Admin"}
                    </Segment>
                  ))}
                </Segmented>
              </Member>
              <Member>
                <Avatar aria-hidden data-person="you">
                  Y
                </Avatar>
                <MemberName>You</MemberName>
                <RoleBadge>Admin</RoleBadge>
              </Member>
              <Hint>Switch Maya&rsquo;s role and watch her screen.</Hint>
            </PanelBody>
          </Panel>
          <Panel role="region" aria-label="Maya's screen">
            <PanelBar>
              <Avatar aria-hidden data-person="maya" data-small>
                M
              </Avatar>
              <PanelTitle>Maya&rsquo;s screen</PanelTitle>
              <RoleBadge data-role={role}>{role === "admin" ? "Admin" : "Member"}</RoleBadge>
            </PanelBar>
            <TodoList>
              {TODOS.map((todo) => {
                const visible = !todo.private || role === "admin";
                return (
                  <Collapse key={todo.id} data-visible={visible || undefined} aria-hidden={!visible}>
                    <div>
                      <TodoItem data-private={todo.private || undefined}>
                        <Dot aria-hidden />
                        <span>{todo.title}</span>
                        {todo.private && (
                          <PrivateBadge>
                            <LockIcon aria-hidden /> Private
                          </PrivateBadge>
                        )}
                      </TodoItem>
                    </div>
                  </Collapse>
                );
              })}
            </TodoList>
          </Panel>
        </Board>
      </Container>
    </Section>
  );
}


const Rule = styled.div`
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
  max-width: ${theme.size(220)};
  margin-inline: auto;

  ${theme.media.md} {
    ${theme.grid.columns(2).alignStart}
  }
`;

const Panel = styled.div`
  ${theme.flex.column}
  min-width: 0;
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.xl};
  ${theme.color.canvas.asBg}
  ${theme.elevation.raised}
  overflow: hidden;
`;

const PanelBar = styled.div`
  ${theme.flex.alignCenter.gap("inline")}
  padding: ${theme.size(3)} ${theme.size(4)};
  border-bottom: 1px solid ${theme.color.border};
  ${theme.color.sunken.alpha(40).asBg}
  ${theme.icon.size(theme.size(4))}
  ${theme.icon.color(theme.color.brand)}
`;

const PanelTitle = styled.span`
  ${theme.type.body.medium}
  margin-right: auto;
`;

const PanelBody = styled.div`
  ${theme.flex.column.gap("inline")}
  padding: ${theme.size(4)};
`;

const Label = styled.p`
  ${theme.type.caption.medium.uppercase.tracking("wide")}
  ${theme.color.textSecondary.asColor}
`;

const Member = styled.div`
  ${theme.flex.alignCenter.gap("inline")}
  padding: ${theme.size(2)} 0;
`;

const MemberName = styled.span`
  ${theme.type.body.medium}
  margin-right: auto;
`;

const Avatar = styled.span`
  ${theme.flex.center}
  flex-shrink: 0;
  width: ${theme.size(8)};
  height: ${theme.size(8)};
  border-radius: ${theme.radius.full};
  ${theme.type.body.semibold}
  ${theme.color.accent.asSurface}

  &[data-person="you"] {
    ${theme.color.brand.asSurface}
  }
  &[data-small] {
    width: ${theme.size(6)};
    height: ${theme.size(6)};
    ${theme.type.caption.semibold}
  }
`;

const Segmented = styled.div`
  ${theme.flex}
  padding: 3px;
  border-radius: ${theme.radius.lg};
  ${theme.color.sunken.asBg}
`;

const Segment = styled.button`
  padding: ${theme.size(1)} ${theme.size(3)};
  border-radius: ${theme.radius.md};
  ${theme.type.caption.medium}
  ${theme.color.textSecondary.asColor}
  cursor: pointer;
  ${theme.motion.transition("colors")}
  ${theme.state.focusRing}

  &[data-active] {
    ${theme.color.canvas.asBg}
    ${theme.color.text.asColor}
    ${theme.elevation.raised}
  }
`;

const RoleBadge = styled(Badge).attrs({ variant: "outline" })`
  &[data-role="admin"] {
    border-color: ${theme.color.brand.alpha(40)};
    ${theme.color.brand.asColor}
  }
`;

const Hint = styled.p`
  ${theme.type.caption.secondary}
`;

const TodoList = styled.ul`
  ${theme.flex.column}
  padding: ${theme.size(3)};
`;

const Collapse = styled.li`
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows 350ms ${theme.motion.easing.out},
    opacity 250ms ${theme.motion.easing.out};

  & > div {
    overflow: hidden;
  }

  &[data-visible] {
    grid-template-rows: 1fr;
    opacity: 1;
  }
`;

const TodoItem = styled.div`
  ${theme.flex.alignCenter.gap("inline")}
  margin-block: ${theme.size(0.75)};
  padding: ${theme.size(2)} ${theme.size(2.5)};
  border-radius: ${theme.radius.md};
  border: 1px solid ${theme.color.border};
  ${theme.type.body}

  span {
    ${theme.type.body.ellipsis}
    margin-right: auto;
  }
  &[data-private] {
    border-color: ${theme.color.brand.alpha(35)};
    ${theme.color.brandTint.asBg}
  }
`;

const Dot = styled.i`
  flex-shrink: 0;
  width: ${theme.size(1.5)};
  height: ${theme.size(1.5)};
  border-radius: ${theme.radius.full};
  ${theme.color.textSecondary.asBg}

  [data-private] > & {
    ${theme.color.brand.asBg}
  }
`;

const PrivateBadge = styled(Badge).attrs({ variant: "outline" })`
  flex-shrink: 0;
  border-color: ${theme.color.brand.alpha(40)};
  ${theme.color.brand.asColor}
  ${theme.icon.size(theme.size(3))}
`;

