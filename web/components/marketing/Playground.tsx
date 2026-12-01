"use client";

import { EyeIcon, EyeOffIcon, PencilIcon, RotateCcwIcon, ShieldIcon, ShieldOffIcon, BanIcon } from "lucide-react";
import { useState } from "react";
import styled, { keyframes } from "styled-components";
import { Badge } from "../../ui/components/Badge";
import { Button } from "../../ui/components/Button";
import { theme } from "../../ui/theme";
import { Container, Section, SectionHeader } from "./primitives";

type Viewer = "alice" | "bob";
type Role = "member" | "admin";
type Tone = "add" | "remove" | "update" | "muted" | "reject";

interface Issue {
  id: string;
  title: string;
  hidden: boolean;
}

interface Line {
  tone: Tone;
  text: string;
}

interface Packet {
  syncId: number;
  label: string;
  lines: Record<Viewer, Line[]>;
}

interface State {
  bobRole: Role;
  issues: Issue[];
  log: Packet[];
  renames: number;
}

const MEMBER = "team.member|core";
const ADMIN = "team.admin|core";
const VIEWERS: Viewer[] = ["alice", "bob"];
const NAMES: Record<Viewer, string> = { alice: "Alice", bob: "Bob" };

const INITIAL_ISSUES: Issue[] = [
  { id: "I-1", title: "Fix login redirect", hidden: false },
  { id: "I-2", title: "Salary bands for Q3", hidden: true },
  { id: "I-3", title: "Ship v2 sync", hidden: false },
];

const RENAMES = ["Ship v2 sync today", "Ship v2 sync (for real)", "Ship v2 sync"];

function groupsOf(viewer: Viewer, bobRole: Role) {
  return viewer === "alice" || bobRole === "admin" ? [MEMBER, ADMIN] : [MEMBER];
}

function routeOf(issue: Issue) {
  return issue.hidden ? ADMIN : MEMBER;
}

function canSee(viewer: Viewer, bobRole: Role, issue: Issue) {
  return groupsOf(viewer, bobRole).includes(routeOf(issue));
}

function initialState(): State {
  const lines = (viewer: Viewer): Line[] => {
    const rows = INITIAL_ISSUES.filter((issue) => canSee(viewer, "member", issue));
    return [
      { tone: "add", text: `meta  groups [${groupsOf(viewer, "member").join(", ")}]` },
      { tone: "add", text: `rows  issue × ${rows.length}  (${rows.map((r) => r.id).join(", ")})` },
    ];
  };
  return {
    bobRole: "member",
    issues: INITIAL_ISSUES,
    log: [{ syncId: 41, label: "Bootstrap", lines: { alice: lines("alice"), bob: lines("bob") } }],
    renames: 0,
  };
}

/** What a row write sends each viewer: the full row to those who can read it, an id-only delete to those who just lost it. */
function rowDeltas(before: Issue, after: Issue, bobRole: Role): Record<Viewer, Line[]> {
  const result = { alice: [] as Line[], bob: [] as Line[] };
  for (const viewer of VIEWERS) {
    const had = canSee(viewer, bobRole, before);
    const has = canSee(viewer, bobRole, after);
    const fields = after.hidden !== before.hidden ? `hidden: ${after.hidden}` : `title: "${after.title}"`;
    if (had && has) result[viewer].push({ tone: "update", text: `upsert issue ${after.id}  { ${fields} }` });
    else if (has) result[viewer].push({ tone: "add", text: `upsert issue ${after.id}  (move-in, full row)` });
    else if (had) result[viewer].push({ tone: "remove", text: `delete issue ${after.id}  { moved: true }` });
    else result[viewer].push({ tone: "muted", text: "nothing: never sees the payload" });
  }
  return result;
}

export function Playground() {
  const [state, setState] = useState(initialState);
  const { bobRole, issues, log } = state;
  const latest = log[0]!;

  const push = (next: Omit<State, "log">, label: string, lines: Record<Viewer, Line[]>) =>
    setState((current) => ({ ...next, log: [{ syncId: current.log[0]!.syncId + 1, label, lines }, ...current.log].slice(0, 5) }));

  const toggleRole = () => {
    const nextRole: Role = bobRole === "admin" ? "member" : "admin";
    const hidden = issues.filter((issue) => issue.hidden);
    const member = `upsert teamMember bob  { role: "${nextRole}" }`;
    const bob: Line[] = [{ tone: "update", text: member }];
    if (nextRole === "admin") {
      bob.push({ tone: "add", text: `groups  { add: ["${ADMIN}"] }` });
      for (const issue of hidden) bob.push({ tone: "add", text: `upsert issue ${issue.id}  (snapshot of new group)` });
    } else {
      bob.push({ tone: "remove", text: `groups  { remove: ["${ADMIN}"] }` });
      for (const issue of hidden) bob.push({ tone: "remove", text: `evict issue ${issue.id}  (outside Bob's groups)` });
    }
    push({ ...state, bobRole: nextRole }, `Alice ${nextRole === "admin" ? "promotes" : "demotes"} Bob`, {
      alice: [{ tone: "update", text: member }],
      bob,
    });
  };

  const update = (id: string, change: (issue: Issue) => Issue, label: string, extra: Partial<State> = {}) => {
    const before = issues.find((issue) => issue.id === id)!;
    const after = change(before);
    push({ ...state, ...extra, issues: issues.map((issue) => (issue.id === id ? after : issue)) }, label, rowDeltas(before, after, bobRole));
  };

  const bobHides = (id: string) => {
    const issue = issues.find((i) => i.id === id)!;
    if (bobRole === "admin") return update(id, (i) => ({ ...i, hidden: true }), `Bob hides ${id}`);
    push(state, `Bob tries to hide ${id}`, {
      alice: [{ tone: "muted", text: "nothing: the write never committed" }],
      bob: [
        { tone: "reject", text: `rejected tx  Forbidden: field "hidden" needs adminOf(team)` },
        { tone: "update", text: `rollback issue ${issue.id}  (optimistic change undone)` },
      ],
    });
  };

  return (
    <Section aria-labelledby="playground-title" id="playground">
      <Container>
        <SectionHeader
          id="playground-title"
          eyebrow="Try it"
          title="Permissions in, deltas out."
          lead="One rule decides who reads an issue: hidden issues are for admins. Change roles and rows on the server, and watch what each client's replica receives. Nobody ever gets a payload they may not read."
        />
        <Board>
          <ClientPanel viewer="alice" role="admin" state={state} packet={latest} />
          <Server>
            <PanelHeader>
              <PanelTitle>Server</PanelTitle>
              <Button size="xs" variant="ghost" onClick={() => setState(initialState())}>
                <RotateCcwIcon /> Reset
              </Button>
            </PanelHeader>
            <Rule>
              <RuleLabel>issue.read</RuleLabel>
              <code>
                or(and(not(i.hidden), <G data-group="member">memberOf</G>(i.team)), and(i.hidden, <G data-group="admin">adminOf</G>(i.team)))
              </code>
            </Rule>
            <Table>
              <tbody>
                <tr>
                  <td colSpan={2}>
                    <strong>Bob</strong> is a <RoleBadge data-role={bobRole}>{bobRole}</RoleBadge>
                  </td>
                  <td>
                    <Button size="xs" variant="outline" onClick={toggleRole}>
                      {bobRole === "admin" ? <ShieldOffIcon /> : <ShieldIcon />}
                      {bobRole === "admin" ? "Demote" : "Promote"}
                    </Button>
                  </td>
                </tr>
                {issues.map((issue) => (
                  <tr key={issue.id}>
                    <td>
                      <IssueTitle>
                        {issue.hidden ? <EyeOffIcon aria-label="hidden" /> : <EyeIcon aria-label="visible" />}
                        {issue.title}
                      </IssueTitle>
                      <GroupTag data-group={issue.hidden ? "admin" : "member"}>→ {routeOf(issue)}</GroupTag>
                    </td>
                    <td />
                    <td>
                      <RowActions>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => update(issue.id, (i) => ({ ...i, hidden: !i.hidden }), `Alice ${issue.hidden ? "unhides" : "hides"} ${issue.id}`)}
                        >
                          {issue.hidden ? "Unhide" : "Hide"}
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Rename ${issue.id}`}
                          onClick={() =>
                            update(
                              issue.id,
                              (i) => ({ ...i, title: i.id === "I-3" ? RENAMES[state.renames % RENAMES.length]! : `${i.title.replace(/ \(edited\)$/, "")}${i.title.endsWith("(edited)") ? "" : " (edited)"}` }),
                              `Alice renames ${issue.id}`,
                              { renames: state.renames + (issue.id === "I-3" ? 1 : 0) },
                            )
                          }
                        >
                          <PencilIcon />
                        </Button>
                      </RowActions>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <BobTries>
              <Button size="xs" variant="secondary" onClick={() => bobHides("I-3")} disabled={issues.find((i) => i.id === "I-3")!.hidden}>
                <BanIcon /> Bob tries to hide “{issues.find((i) => i.id === "I-3")!.title}”
              </Button>
            </BobTries>
            <Log>
              <LogTitle>Sync log</LogTitle>
              <ol>
                {log.map((packet) => (
                  <LogEntry key={packet.syncId} data-latest={packet === latest || undefined}>
                    <SyncId>#{packet.syncId}</SyncId>
                    {packet.label}
                  </LogEntry>
                ))}
              </ol>
            </Log>
          </Server>
          <ClientPanel viewer="bob" role={bobRole} state={state} packet={latest} />
        </Board>
      </Container>
    </Section>
  );
}

function ClientPanel({ viewer, role, state, packet }: { viewer: Viewer; role: Role; state: State; packet: Packet }) {
  const visible = state.issues.filter((issue) => canSee(viewer, state.bobRole, issue));
  return (
    <Client data-viewer={viewer}>
      <PanelHeader>
        <Who>
          <Avatar aria-hidden>{NAMES[viewer][0]}</Avatar>
          <span>
            <PanelTitle>{NAMES[viewer]}&rsquo;s client</PanelTitle>
            <RoleBadge data-role={role}>{role}</RoleBadge>
          </span>
        </Who>
      </PanelHeader>
      <Groups>
        {groupsOf(viewer, state.bobRole).map((group) => (
          <GroupTag key={group} data-group={group === ADMIN ? "admin" : "member"}>
            {group}
          </GroupTag>
        ))}
      </Groups>
      <SubTitle>Local replica · {visible.length} issues</SubTitle>
      <Replica>
        {visible.map((issue) => (
          <ReplicaRow key={`${issue.id}-${issue.title}-${issue.hidden}`}>
            {issue.hidden ? <EyeOffIcon aria-label="hidden" /> : <EyeIcon aria-label="visible" />}
            <span>{issue.title}</span>
            <IssueId>{issue.id}</IssueId>
          </ReplicaRow>
        ))}
      </Replica>
      <SubTitle>Received in #{packet.syncId}</SubTitle>
      <Packet key={packet.syncId}>
        {packet.lines[viewer].map((line, index) => (
          <PacketLine key={index} data-tone={line.tone}>
            {line.text}
          </PacketLine>
        ))}
      </Packet>
    </Client>
  );
}

const flash = keyframes`
  from { background-color: var(--flash); }
  to { background-color: transparent; }
`;

const slideIn = keyframes`
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: none; }
`;

const Board = styled.div`
  ${theme.grid.gap("related")}

  ${theme.media.lg} {
    ${theme.grid.columns("minmax(0, 1fr) minmax(0, 1.25fr) minmax(0, 1fr)").alignStart}
  }
  ${theme.media.belowLg} {
    & > :nth-child(2) {
      order: -1;
    }
  }
`;

const panel = `
  ${theme.surface.panel.padding}
  ${theme.flex.column.gap("related")}
  min-width: 0;
`;

const Server = styled.div`
  ${panel}
  ${theme.color.canvas.asBg}
  ${theme.elevation.raised}
`;

const Client = styled.div`
  ${panel}
  ${theme.color.sunken.alpha(50).asBg}
`;

const PanelHeader = styled.div`
  ${theme.flex.alignCenter.justifyBetween.gap("inline")}
`;

const PanelTitle = styled.span`
  ${theme.type.heading}
  margin-right: ${theme.size(2)};
`;

const Who = styled.div`
  ${theme.flex.alignCenter.gap("related")}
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

const RoleBadge = styled(Badge).attrs({ variant: "outline" })`
  &[data-role="admin"] {
    border-color: ${theme.color.brand.alpha(40)};
    ${theme.color.brand.asColor}
  }
`;

const Rule = styled.div`
  ${theme.flex.column.gap("tight")}
  padding: ${theme.size(3)};
  border-radius: ${theme.radius.md};
  ${theme.color.code.asBg}
  border: 1px solid ${theme.color.border};

  code {
    ${theme.type.caption.mono}
    line-height: 1.6;
    overflow-wrap: anywhere;
  }
`;

const RuleLabel = styled.span`
  ${theme.type.caption.medium.secondary}
`;

const G = styled.span`
  font-weight: 600;
  &[data-group="admin"] {
    ${theme.color.brand.asColor}
  }
  &[data-group="member"] {
    ${theme.color.success.asColor}
  }
`;

const Table = styled.table`
  width: 100%;
  ${theme.type.body}

  td {
    padding-block: ${theme.size(2)};
    border-bottom: 1px solid ${theme.color.border};
    vertical-align: middle;
  }
  td:last-child {
    text-align: right;
  }
  tr:last-child td {
    border-bottom: 0;
  }
`;

const IssueTitle = styled.span`
  ${theme.flex.alignCenter.gap("inline")}
  ${theme.icon.size(theme.size(3.5))}
  ${theme.icon.color(theme.color.textSecondary)}
`;

const GroupTag = styled.span`
  display: inline-block;
  margin-top: ${theme.size(1)};
  padding: 0 ${theme.size(1.5)};
  border-radius: ${theme.radius.sm};
  ${theme.type.caption.mono}
  font-size: 0.6875rem;
  ${theme.color.success.alpha(12).asBg}
  ${theme.color.success.asColor}

  &[data-group="admin"] {
    ${theme.color.brandTint.asBg}
    ${theme.color.brand.asColor}
  }
`;

const RowActions = styled.span`
  ${theme.flex.inline.alignCenter.gap("tight")}
`;

const BobTries = styled.div`
  ${theme.flex.wrap}
`;

const Log = styled.div`
  ${theme.flex.column.gap("inline")}
  padding-top: ${theme.size(2)};
  border-top: 1px solid ${theme.color.border};

  ol {
    ${theme.flex.column.gap("tight")}
  }
`;

const LogTitle = styled.span`
  ${theme.type.caption.medium.uppercase.tracking("wide")}
  ${theme.color.textSecondary.asColor}
`;

const LogEntry = styled.li`
  ${theme.flex.alignCenter.gap("inline")}
  ${theme.type.caption.secondary}

  &[data-latest] {
    ${theme.color.text.asColor}
    animation: ${slideIn} 300ms ${theme.motion.easing.out};
  }
`;

const SyncId = styled.span`
  ${theme.type.caption.mono.tabular}
  ${theme.color.brand.asColor}
`;

const Groups = styled.div`
  ${theme.flex.wrap.gap("tight")}
  ${GroupTag} {
    margin-top: 0;
  }
`;

const SubTitle = styled.span`
  ${theme.type.caption.medium.uppercase.tracking("wide")}
  ${theme.color.textSecondary.asColor}
  margin-top: ${theme.size(1)};
`;

const Replica = styled.ul`
  ${theme.flex.column.gap("tight")}
  min-height: ${theme.size(30)};
`;

const ReplicaRow = styled.li`
  ${theme.flex.alignCenter.gap("inline")}
  padding: ${theme.size(2)} ${theme.size(2.5)};
  border-radius: ${theme.radius.md};
  border: 1px solid ${theme.color.border};
  ${theme.color.canvas.asBg}
  ${theme.type.body}
  ${theme.icon.size(theme.size(3.5))}
  ${theme.icon.color(theme.color.textSecondary)}
  --flash: ${theme.color.brand.alpha(18)};
  animation: ${flash} 1.2s ${theme.motion.easing.out};

  span:nth-child(2) {
    flex: 1;
    min-width: 0;
    ${theme.type.body.ellipsis}
  }
`;

const IssueId = styled.span`
  ${theme.type.caption.mono.secondary}
`;

const Packet = styled.div`
  ${theme.flex.column.gap("tight")}
  animation: ${slideIn} 300ms ${theme.motion.easing.out};
`;

const PacketLine = styled.code`
  display: block;
  padding: ${theme.size(1)} ${theme.size(2)};
  border-left: 2px solid ${theme.color.border};
  border-radius: 0 ${theme.radius.sm} ${theme.radius.sm} 0;
  ${theme.type.caption.mono}
  font-size: 0.71875rem;
  overflow-wrap: anywhere;
  ${theme.color.canvas.asBg}

  &[data-tone="add"] {
    border-left-color: ${theme.color.success};
  }
  &[data-tone="update"] {
    border-left-color: ${theme.color.brand};
  }
  &[data-tone="remove"],
  &[data-tone="reject"] {
    border-left-color: ${theme.color.danger};
  }
  &[data-tone="reject"] {
    ${theme.color.danger.asColor}
  }
  &[data-tone="muted"] {
    ${theme.color.textSecondary.asColor}
    font-style: italic;
  }
`;
