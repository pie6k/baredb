"use client";

import { createClient, type ClientDb, type EntityOf } from "@clientdb/client";
import { LoopbackServer } from "@clientdb/client/testing";
import { live, useLive } from "@clientdb/react";
import { ZapIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import styled from "styled-components";
import { Button } from "../../ui/components/Button";
import { theme } from "../../ui/theme";
import { ASSIGNEES, bigSchema, STATUSES } from "./demoSchemas";

type BigDb = ClientDb<typeof bigSchema>;
type Issue = EntityOf<typeof bigSchema, "issue">;

const ROWS = 100_000;
const WORDS = ["Fix", "Add", "Polish", "Refactor", "Speed up", "Document", "Remove", "Rename", "Test", "Ship"];
const THINGS = ["login redirect", "billing page", "search index", "onboarding", "dark mode", "export to CSV", "mobile nav", "invite flow", "audit log", "keyboard shortcuts", "image uploads", "notifications"];

function createBigDb(): { db: BigDb; loadMs: number } {
  const server = new LoopbackServer(bigSchema);
  let db: BigDb;
  const transport = server.connect((packet) => db.receive(packet));
  db = createClient({ schema: bigSchema, viewerId: "you", transport });
  const rows: unknown[][] = new Array(ROWS);
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < ROWS; i++) {
    const id = `i${i}`;
    // Field order: id, number, title, status, priority, assignee, updatedAt.
    rows[i] = [
      id,
      i + 1,
      `${WORDS[Math.floor(random() * WORDS.length)]} ${THINGS[Math.floor(random() * THINGS.length)]}`,
      STATUSES[Math.floor(random() * STATUSES.length)],
      Math.floor(random() * 4),
      ASSIGNEES[Math.floor(random() * ASSIGNEES.length)],
      1_700_000_000_000 + i * 60_000,
    ];
  }
  server.seed("issue", rows.map((r) => ({ id: r[0], number: r[1], title: r[2], status: r[3], priority: r[4], assignee: r[5], updatedAt: r[6] })) as never);
  const started = performance.now();
  db.ingest("issue", rows);
  return { db, loadMs: performance.now() - started };
}

export function HundredKDemo() {
  const [state, setState] = useState<{ db: BigDb; loadMs: number } | null>(null);

  useEffect(() => {
    // After first paint, so the page never waits for the demo data.
    const handle = setTimeout(() => setState(createBigDb()), 50);
    return () => clearTimeout(handle);
  }, []);

  return (
    <Frame>
      {state ? <Explorer db={state.db} loadMs={state.loadMs} /> : <Loading>Generating 100,000 issues in your browser…</Loading>}
    </Frame>
  );
}

function Explorer({ db, loadMs }: { db: BigDb; loadMs: number }) {
  const [status, setStatus] = useState<(typeof STATUSES)[number]>("in progress");
  const [assignee, setAssignee] = useState<string | null>(null);

  const query = useMemo(() => {
    const filter = assignee ? { status, assignee } : { status };
    return () => db.issue.where(filter).orderBy("updatedAt", "desc");
  }, [db, status, assignee]);

  const timing = useMemo(() => {
    const started = performance.now();
    const result = query().limit(12).all;
    const ms = performance.now() - started;
    return { ms, first: result.length };
  }, [query]);

  const issues = useLive(() => query().limit(12).all, [query]);
  const total = useLive(() => query().count, [query]);
  const all = useLive(() => db.issue.count, [db]);

  const editRandom = () => {
    const visible = issues[Math.floor(Math.random() * issues.length)];
    if (!visible) return;
    visible.update({ title: `${visible.title.replace(/ ✓$/, "")} ✓`, updatedAt: Date.now() });
  };

  return (
    <>
      <Toolbar>
        <Group role="radiogroup" aria-label="Status">
          {STATUSES.map((s) => (
            <Chip key={s} role="radio" aria-checked={s === status} data-active={s === status || undefined} onClick={() => setStatus(s)}>
              {s}
            </Chip>
          ))}
        </Group>
        <Select value={assignee ?? ""} onChange={(e) => setAssignee(e.target.value || null)} aria-label="Assignee">
          <option value="">Anyone</option>
          {ASSIGNEES.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </Select>
      </Toolbar>
      <Stats>
        <Stat>
          <strong>{all.toLocaleString("en-US")}</strong> issues in memory
        </Stat>
        <Stat>
          <strong>{total.toLocaleString("en-US")}</strong> match
        </Stat>
        <Stat data-highlight>
          <ZapIcon aria-hidden /> filtered and sorted in <strong>{timing.ms < 1 ? timing.ms.toFixed(2) : timing.ms.toFixed(1)} ms</strong>
        </Stat>
        <Stat>loaded in {Math.round(loadMs)} ms</Stat>
      </Stats>
      <Table>
        <tbody>
          {issues.map((issue) => (
            <IssueRow key={issue.id} issue={issue} />
          ))}
        </tbody>
      </Table>
      <Footer>
        <span>The real clientdb client, running in this tab. Change a filter, or edit a row: the list re-sorts instantly.</span>
        <Button size="xs" variant="outline" onClick={editRandom}>
          Edit a random row
        </Button>
      </Footer>
    </>
  );
}

const IssueRow = live(({ issue }: { issue: Issue }) => (
  <tr key={`${issue.id}-${issue.updatedAt}`}>
    <td>
      <IssueNumber>#{issue.number}</IssueNumber>
    </td>
    <td>{issue.title}</td>
    <td>
      <Priority data-p={issue.priority}>P{issue.priority}</Priority>
    </td>
    <td>{issue.assignee}</td>
  </tr>
));

const Frame = styled.div`
  ${theme.flex.column.gap("related")}
  min-height: ${theme.size(120)};
  padding: ${theme.size(4)};
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.xl};
  ${theme.color.canvas.asBg}
  ${theme.elevation.showcase}
`;

const Loading = styled.p`
  margin: auto;
  ${theme.type.body.secondary}
`;

const Toolbar = styled.div`
  ${theme.flex.wrap.alignCenter.justifyBetween.gap("inline")}
`;

const Group = styled.div`
  ${theme.flex.wrap.gap("tight")}
`;

const Chip = styled.button`
  padding: ${theme.size(1)} ${theme.size(3)};
  border-radius: ${theme.radius.full};
  border: 1px solid ${theme.color.border};
  ${theme.type.caption.medium}
  text-transform: capitalize;
  cursor: pointer;
  ${theme.motion.transition("colors")}
  ${theme.state.hover(theme.color.sunken.asBg)}

  &[data-active] {
    ${theme.color.accent.asSurface}
    border-color: ${theme.color.accent};
  }
`;

const Select = styled.select`
  ${theme.field.sm.height.paddingX.radius}
  border: 1px solid ${theme.color.borderControl};
  ${theme.color.canvas.asBg}
  ${theme.type.body}
`;

const Stats = styled.div`
  ${theme.flex.wrap.gap("related")}
  ${theme.type.caption.secondary}
`;

const Stat = styled.span`
  ${theme.flex.alignCenter.gap("tight")}
  strong {
    ${theme.color.text.asColor}
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  &[data-highlight] {
    ${theme.color.brand.asColor}
    ${theme.icon.size(theme.size(3.5))}
    strong {
      ${theme.color.brand.asColor}
    }
  }
`;

const Table = styled.table`
  width: 100%;
  ${theme.type.body}
  td {
    padding: ${theme.size(1.75)} ${theme.size(2)};
    border-bottom: 1px solid ${theme.color.border};
    white-space: nowrap;
  }
  td:nth-child(2) {
    width: 100%;
    max-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  tr {
    animation: none;
  }
`;

const IssueNumber = styled.span`
  ${theme.type.caption.mono.secondary}
`;

const Priority = styled.span`
  ${theme.type.caption.medium}
  padding: 0 ${theme.size(1.5)};
  border-radius: ${theme.radius.sm};
  ${theme.color.sunken.asBg}
  &[data-p="0"] {
    ${theme.color.danger.asColor}
  }
`;

const Footer = styled.div`
  ${theme.flex.wrap.alignCenter.justifyBetween.gap("inline")}
  ${theme.type.caption.secondary}
`;
