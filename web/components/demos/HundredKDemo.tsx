"use client";

import { createDatabaseClient, type ClientDb, type Collection, type EntityOf } from "@clientdb/client";
import { LoopbackServer } from "@clientdb/client/testing";
import { live, useLive } from "@clientdb/react";
import { ChevronDownIcon, SearchIcon, ZapIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import styled from "styled-components";
import { Button } from "../../ui/components/Button";
import { theme } from "../../ui/theme";
import { ASSIGNEES, bigSchema, STATUSES } from "./demoSchemas";

type BigDb = ClientDb<typeof bigSchema>;
type Issue = EntityOf<typeof bigSchema, "issue">;
type Status = (typeof STATUSES)[number];

const ROWS = 100_000;
const NOW = Date.UTC(2026, 11, 2, 12);
const DAY = 86_400_000;
const VERBS = ["Fix", "Add", "Polish", "Refactor", "Speed up", "Document", "Remove", "Rename", "Test", "Redesign", "Localize", "Debug"];
const THINGS = [
  "login redirect", "billing page", "search index", "onboarding", "dark mode", "CSV export", "mobile nav",
  "invite flow", "audit log", "keyboard shortcuts", "image uploads", "notifications", "password reset",
  "pricing table", "team settings", "file previews", "webhooks", "calendar sync", "avatar picker", "API tokens",
];
const WHERE = ["", "", "", " on Safari", " on Android", " for admins", " in settings", " after signup", " for large teams", " in the sidebar", " on slow networks", " in Polish"];
const SEARCH_EXAMPLES = ["safari", "billing", "dark mode", "webhooks"];

const SORTS = {
  updated: { label: "Recently updated", apply: (c: Collection<Issue>) => c.orderBy("updatedAt", "desc") },
  priority: { label: "Priority", apply: (c: Collection<Issue>) => c.orderBy("priority").orderBy("updatedAt", "desc") },
  oldest: { label: "Oldest first", apply: (c: Collection<Issue>) => c.orderBy("number") },
} as const;
type SortKey = keyof typeof SORTS;

/**
 * Plain lowercase titles for substring search. Scanning them is a few milliseconds; the matching ids then go to
 * clientdb as an indexed `id: [...]` filter, so the 100k-row scan never runs inside reactive tracking.
 */
type TitleIndex = Map<string, string>;

interface Demo {
  db: BigDb;
  titles: TitleIndex;
  loadMs: number;
}

function createBigDb(): Demo {
  const server = new LoopbackServer(bigSchema);
  let db: BigDb;
  const transport = server.connect((packet) => db.$receive(packet));
  db = createDatabaseClient({ schema: bigSchema, network: false, transport });
  const rows: unknown[][] = new Array(ROWS);
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  for (let i = 0; i < ROWS; i++) {
    // Field order: id, number, title, status, priority, assignee, updatedAt.
    rows[i] = [
      `i${i}`,
      i + 1,
      `${pick(VERBS)} ${pick(THINGS)}${pick(WHERE)}`,
      pick(STATUSES),
      Math.floor(random() * 4),
      pick(ASSIGNEES),
      NOW - Math.floor(random() * random() * 365 * DAY),
    ];
  }
  server.seed("issue", rows.map((r) => ({ id: r[0], number: r[1], title: r[2], status: r[3], priority: r[4], assignee: r[5], updatedAt: r[6] })) as never);
  const started = performance.now();
  db.$ingest("issue", rows);
  const loadMs = performance.now() - started;
  const titles: TitleIndex = new Map(rows.map((r) => [r[0] as string, (r[2] as string).toLowerCase()]));
  return { db, titles, loadMs };
}

export function HundredKDemo() {
  const [state, setState] = useState<Demo | null>(null);

  useEffect(() => {
    // After first paint, so the page never waits for the demo data.
    const handle = setTimeout(() => setState(createBigDb()), 50);
    return () => clearTimeout(handle);
  }, []);

  return (
    <Frame>
      {state ? <Explorer demo={state} /> : <Loading>Generating 100,000 issues in your browser…</Loading>}
    </Frame>
  );
}

function Explorer({ demo: { db, titles, loadMs } }: { demo: Demo }) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<Status | "all">("all");
  const [assignee, setAssignee] = useState<string | null>(null);
  const [sort, setSort] = useState<SortKey>("updated");
  const [titlesVersion, setTitlesVersion] = useState(0);
  const typed = search.trim().toLowerCase();
  // One letter matches most rows and narrows nothing; searching starts at two.
  const term = typed.length >= 2 ? typed : "";

  const query = useMemo(() => {
    const filter: Record<string, unknown> = { ...(status !== "all" && { status }), ...(assignee && { assignee }) };
    if (term) {
      const ids: string[] = [];
      for (const [id, title] of titles) if (title.includes(term)) ids.push(id);
      filter.id = ids;
    }
    const matching: Collection<Issue> = Object.keys(filter).length ? db.issue.where(filter as never) : db.issue;
    return { matching, sorted: SORTS[sort].apply(matching) };
  }, [db, titles, titlesVersion, status, assignee, sort, term]);

  const issues = useLive(() => query.sorted.limit(12).all, [query]);
  // Counted once per change, unobserved and unsorted: a live count would keep every match sorted in memory.
  const total = useMemo(() => query.matching.count, [query]);
  const all = useLive(() => db.issue.count, [db]);

  // From the input event to the next painted frame: what the user actually waits for.
  const changedAt = useRef<number | null>(null);
  const [lastMs, setLastMs] = useState<number | null>(null);
  const changed = <T,>(apply: (value: T) => void) => (value: T) => {
    changedAt.current = performance.now();
    apply(value);
  };
  useLayoutEffect(() => {
    const started = changedAt.current;
    if (started === null) return;
    changedAt.current = null;
    requestAnimationFrame(() => setLastMs(performance.now() - started));
  }, [query]);

  const editRandom = () => {
    const visible = issues[Math.floor(Math.random() * issues.length)];
    if (!visible) return;
    const title = `${visible.title.replace(/ ✓$/, "")} ✓`;
    visible.update({ title, updatedAt: Date.now() });
    titles.set(visible.id, title.toLowerCase());
    setTitlesVersion((v) => v + 1);
  };

  return (
    <>
      <Search>
        <SearchIcon aria-hidden />
        <SearchInput
          value={search}
          onChange={(e) => changed(setSearch)(e.target.value)}
          placeholder={`Search ${all.toLocaleString("en-US")} issues…`}
          aria-label="Search issues"
        />
        <Examples>
          {SEARCH_EXAMPLES.map((example) => (
            <Example key={example} type="button" onClick={() => changed(setSearch)(example)}>
              {example}
            </Example>
          ))}
        </Examples>
      </Search>
      <Toolbar>
        <Group role="radiogroup" aria-label="Status">
          {(["all", ...STATUSES] as const).map((s) => (
            <Chip key={s} role="radio" aria-checked={s === status} data-active={s === status || undefined} onClick={() => changed(setStatus)(s)}>
              {s === "all" ? "Any status" : s}
            </Chip>
          ))}
        </Group>
        <Selects>
          <SelectBox value={assignee ?? ""} onChange={(e) => changed(setAssignee)(e.target.value || null)} aria-label="Assignee">
            <option value="">Anyone</option>
            {ASSIGNEES.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </SelectBox>
          <SelectBox value={sort} onChange={(e) => changed(setSort)(e.target.value as SortKey)} aria-label="Sort by">
            {(Object.keys(SORTS) as SortKey[]).map((key) => (
              <option key={key} value={key}>
                {SORTS[key].label}
              </option>
            ))}
          </SelectBox>
        </Selects>
      </Toolbar>
      <Stats>
        <Stat data-highlight>
          <ZapIcon aria-hidden /> <strong>{total.toLocaleString("en-US")}</strong> of {all.toLocaleString("en-US")}
          {lastMs !== null && (
            <>
              , on screen in <strong>{Math.round(lastMs)} ms</strong>
            </>
          )}
        </Stat>
        <Stat>
          {typed.length === 1 ? "Type one more letter to search" : `all ${all.toLocaleString("en-US")} loaded in ${Math.round(loadMs)} ms`}
        </Stat>
      </Stats>
      <Table>
        <tbody>
          {issues.map((issue) => (
            <IssueRow key={issue.id} issue={issue} term={term} />
          ))}
          {issues.length === 0 && (
            <tr>
              <td colSpan={5}>No issues match.</td>
            </tr>
          )}
        </tbody>
      </Table>
      <Footer>
        <span>The real clientdb client, running in this tab. Search, filter or edit a row: the list updates instantly.</span>
        <Button size="xs" variant="outline" onClick={editRandom}>
          Edit a random row
        </Button>
      </Footer>
    </>
  );
}

function ago(time: number) {
  if (time >= NOW) return "just now";
  const minutes = Math.floor((NOW - time) / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
  const days = Math.floor((NOW - time) / DAY);
  if (days < 30) return `${days}d ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return "1y ago";
}

function Highlighted({ text, term }: { text: string; term: string }) {
  const at = term ? text.toLowerCase().indexOf(term) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <Mark>{text.slice(at, at + term.length)}</Mark>
      {text.slice(at + term.length)}
    </>
  );
}

const IssueRow = live(({ issue, term }: { issue: Issue; term: string }) => (
  <tr key={`${issue.id}-${issue.updatedAt}`}>
    <td>
      <IssueNumber>#{issue.number}</IssueNumber>
    </td>
    <td>
      <Highlighted text={issue.title} term={term} />
    </td>
    <td>
      <StatusText>{issue.status}</StatusText>
    </td>
    <td>
      <Priority data-p={issue.priority}>P{issue.priority}</Priority>
    </td>
    <td>{issue.assignee}</td>
    <td>
      <When>{ago(issue.updatedAt)}</When>
    </td>
  </tr>
));

const Frame = styled.div`
  ${theme.flex.column.gap("related")}
  min-height: ${theme.size(150)};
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

const Search = styled.div`
  ${theme.flex.wrap.alignCenter.gap("inline")}
  padding: ${theme.size(2)} ${theme.size(3)};
  border: 1px solid ${theme.color.borderControl};
  border-radius: ${theme.radius.lg};
  ${theme.icon.size(theme.size(4.5))}
  ${theme.icon.color(theme.color.textSecondary)}

  &:focus-within {
    border-color: ${theme.color.brand};
  }
`;

const SearchInput = styled.input`
  flex: 1;
  min-width: ${theme.size(40)};
  border: none;
  outline: none;
  background: transparent;
  ${theme.type.bodyLarge}
`;

const Examples = styled.div`
  ${theme.flex.wrap.gap("tight")}
`;

const Example = styled.button`
  padding: ${theme.size(0.5)} ${theme.size(2.5)};
  border-radius: ${theme.radius.full};
  ${theme.color.sunken.asBg}
  ${theme.type.caption.medium.secondary}
  cursor: pointer;
  ${theme.motion.transition("colors")}
  ${theme.state.hover(theme.color.text.asColor)}
`;

const Toolbar = styled.div`
  ${theme.flex.wrap.alignCenter.justifyBetween.gap("inline")}
`;

const Group = styled.div`
  ${theme.flex.wrap.gap("tight")}
`;

const Selects = styled.div`
  ${theme.flex.gap("tight")}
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

function SelectBox(props: ComponentProps<"select">) {
  return (
    <SelectWrap>
      <Select {...props} />
      <ChevronDownIcon aria-hidden />
    </SelectWrap>
  );
}

const SelectWrap = styled.span`
  position: relative;
  display: inline-flex;

  & > svg {
    position: absolute;
    right: ${theme.size(2.5)};
    top: 50%;
    width: ${theme.size(4)};
    height: ${theme.size(4)};
    transform: translateY(-50%);
    pointer-events: none;
    ${theme.color.textSecondary.asColor}
  }
`;

const Select = styled.select`
  ${theme.field.sm.height.paddingX.radius}
  appearance: none;
  padding-right: ${theme.size(8)};
  border: 1px solid ${theme.color.borderControl};
  ${theme.color.canvas.asBg}
  ${theme.type.body}
  cursor: pointer;
`;

const Stats = styled.div`
  ${theme.flex.wrap.alignCenter.justifyBetween.gap("related")}
  ${theme.type.body.secondary}
`;

const Stat = styled.span`
  ${theme.flex.alignCenter.gap("tight")}
  ${theme.type.caption.secondary}
  strong {
    ${theme.color.text.asColor}
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  &[data-highlight] {
    ${theme.type.body}
    ${theme.color.brand.asColor}
    ${theme.icon.size(theme.size(4))}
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
  ${theme.media.belowMd} {
    td:nth-child(3),
    td:nth-child(6) {
      display: none;
    }
  }
`;

const IssueNumber = styled.span`
  ${theme.type.caption.mono.secondary}
`;

const Mark = styled.mark`
  border-radius: 3px;
  ${theme.color.brand.alpha(25).asBg}
  color: inherit;
`;

const StatusText = styled.span`
  ${theme.type.caption.secondary}
  text-transform: capitalize;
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

const When = styled.span`
  ${theme.type.caption.secondary}
`;

const Footer = styled.div`
  ${theme.flex.wrap.alignCenter.justifyBetween.gap("inline")}
  ${theme.type.caption.secondary}
`;
