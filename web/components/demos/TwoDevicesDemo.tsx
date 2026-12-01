"use client";

import { createClient, type ClientDb, type EntityOf, type SyncPacket } from "@clientdb/client";
import { LoopbackServer } from "@clientdb/client/testing";
import { live, useLive } from "@clientdb/react";
import { CheckIcon, LaptopIcon, PlusIcon, SmartphoneIcon, Trash2Icon, Undo2Icon, WifiIcon, WifiOffIcon } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import styled, { keyframes } from "styled-components";
import { Button } from "../../ui/components/Button";
import { theme } from "../../ui/theme";
import { tasksSchema } from "./demoSchemas";

type TasksDb = ClientDb<typeof tasksSchema>;
type Task = EntityOf<typeof tasksSchema, "task">;

const SEED = [
  { id: "t1", title: "Design the onboarding flow", done: true, createdAt: 1 },
  { id: "t2", title: "Write the launch post", done: false, createdAt: 2 },
  { id: "t3", title: "Invite the beta testers", done: false, createdAt: 3 },
];

const LATENCIES = [
  { label: "Fast", ms: 80 },
  { label: "Slow 3G", ms: 900 },
];

interface Device {
  db: TasksDb;
  setOnline(online: boolean): void;
}

/**
 * Two real clientdb clients connected to an in-memory server. The network delay is simulated on both legs, so the
 * editing side stays instant while the other device catches up a moment later.
 */
function createDemo(latency: { current: number }) {
  const server = new LoopbackServer(tasksSchema);
  server.seed("task", SEED);

  const makeDevice = (viewerId: string): Device => {
    let online = true;
    const outbox: SyncPacket[] = [];
    let db: TasksDb;
    const deliver = (packet: SyncPacket) => setTimeout(() => (online ? db.receive(packet) : outbox.push(packet)), latency.current);
    const transport = server.connect(deliver);
    const pending: Parameters<typeof transport.send>[0][] = [];
    db = createClient({
      schema: tasksSchema,
      viewerId,
      transport: {
        send: (txs) => {
          if (!online) return void pending.push(txs);
          setTimeout(() => transport.send(txs), latency.current);
        },
      },
    });
    db.ingest("task", server.snapshot("task"));
    return {
      db,
      setOnline(next) {
        online = next;
        if (!next) return;
        for (const txs of pending.splice(0)) setTimeout(() => transport.send(txs), latency.current);
        for (const packet of outbox.splice(0)) db.receive(packet);
      },
    };
  };

  return { laptop: makeDevice("you"), phone: makeDevice("teammate") };
}

export function TwoDevicesDemo() {
  const latency = useRef(LATENCIES[0]!.ms);
  const [demo] = useState(() => createDemo(latency));
  const [latencyIndex, setLatencyIndex] = useState(0);

  useEffect(() => {
    latency.current = LATENCIES[latencyIndex]!.ms;
  }, [latencyIndex]);

  return (
    <Wrap>
      <Devices>
        <DeviceView name="Your laptop" icon={<LaptopIcon />} device={demo.laptop} />
        <DeviceView name="Teammate's phone" icon={<SmartphoneIcon />} device={demo.phone} compact />
      </Devices>
      <Controls>
        <span>Network between the devices and the server:</span>
        <Segmented role="radiogroup" aria-label="Network speed">
          {LATENCIES.map((option, index) => (
            <SegmentButton key={option.label} role="radio" aria-checked={index === latencyIndex} data-active={index === latencyIndex || undefined} onClick={() => setLatencyIndex(index)}>
              {option.label} · {option.ms} ms
            </SegmentButton>
          ))}
        </Segmented>
      </Controls>
    </Wrap>
  );
}

function DeviceView({ name, icon, device, compact }: { name: string; icon: React.ReactNode; device: Device; compact?: boolean }) {
  const { db } = device;
  const [online, setOnline] = useState(true);
  const tasks = useLive(() => db.task.orderBy("createdAt").all);
  const pending = useLive(() => db.pendingCount);
  const canUndo = useLive(() => db.canUndo);
  const [draft, setDraft] = useState("");

  const add = (event: FormEvent) => {
    event.preventDefault();
    const title = draft.trim();
    if (!title) return;
    db.task.create({ title });
    setDraft("");
  };

  return (
    <DeviceFrame role="region" aria-label={name} data-compact={compact || undefined}>
      <DeviceBar>
        <DeviceName>
          {icon}
          {name}
        </DeviceName>
        <Status data-state={!online ? "offline" : pending > 0 ? "saving" : "saved"}>
          {!online ? "Offline, changes kept locally" : pending > 0 ? `Syncing ${pending}…` : "All changes synced"}
        </Status>
      </DeviceBar>
      <List>
        {tasks.map((task) => (
          <TaskRow key={task.id} task={task} />
        ))}
      </List>
      <AddForm onSubmit={add}>
        <AddInput value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Add a task…" aria-label={`Add a task on ${name}`} />
        <Button type="submit" size="icon-sm" variant="outline" aria-label="Add task">
          <PlusIcon />
        </Button>
      </AddForm>
      <DeviceFooter>
        <Button size="xs" variant="ghost" disabled={!canUndo} onClick={() => db.undo()}>
          <Undo2Icon /> Undo
        </Button>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            device.setOnline(!online);
            setOnline(!online);
          }}
        >
          {online ? <WifiOffIcon /> : <WifiIcon />}
          {online ? "Go offline" : "Back online"}
        </Button>
      </DeviceFooter>
    </DeviceFrame>
  );
}

const TaskRow = live(({ task }: { task: Task }) => (
  <Row data-done={task.done || undefined} key={`${task.id}-${task.done}-${task.title}`}>
    <Check type="button" role="checkbox" aria-checked={task.done} aria-label={`Mark "${task.title}" ${task.done ? "not done" : "done"}`} onClick={() => task.update({ done: !task.done })}>
      {task.done && <CheckIcon />}
    </Check>
    <RowTitle>{task.title}</RowTitle>
    <Remove type="button" aria-label={`Delete "${task.title}"`} onClick={() => task.delete()}>
      <Trash2Icon />
    </Remove>
  </Row>
));

const flash = keyframes`
  from { background-color: var(--flash); }
  to { background-color: transparent; }
`;

const Wrap = styled.div`
  ${theme.flex.column.gap("related")}
`;

const Devices = styled.div`
  ${theme.grid.gap("related")}
  ${theme.media.md} {
    ${theme.grid.columns("minmax(0, 1.35fr) minmax(0, 1fr)").alignStart}
  }
`;

const DeviceFrame = styled.div`
  ${theme.flex.column}
  min-width: 0;
  border: 1px solid ${theme.color.border};
  border-radius: ${theme.radius.xl};
  ${theme.color.canvas.asBg}
  ${theme.elevation.showcase}
  overflow: hidden;

  &[data-compact] {
    ${theme.media.md} {
      max-width: ${theme.size(90)};
      justify-self: center;
      border-radius: ${theme.size(7)};
      border-width: 6px;
      border-color: ${theme.color.sunken};
    }
  }
`;

const DeviceBar = styled.div`
  ${theme.flex.alignCenter.justifyBetween.wrap.gap("inline")}
  padding: ${theme.size(3)} ${theme.size(4)};
  border-bottom: 1px solid ${theme.color.border};
  ${theme.color.sunken.alpha(40).asBg}
`;

const DeviceName = styled.span`
  ${theme.flex.alignCenter.gap("inline")}
  ${theme.type.body.medium}
  ${theme.icon.size(theme.size(4))}
  ${theme.icon.color(theme.color.textSecondary)}
`;

const Status = styled.span`
  ${theme.flex.alignCenter.gap("tight")}
  ${theme.type.caption.secondary}

  &::before {
    content: "";
    width: ${theme.size(1.5)};
    height: ${theme.size(1.5)};
    border-radius: ${theme.radius.full};
    ${theme.color.success.asBg}
  }
  &[data-state="saving"]::before {
    ${theme.color.warning.asBg}
  }
  &[data-state="offline"]::before {
    ${theme.color.textSecondary.asBg}
  }
`;

const List = styled.ul`
  ${theme.flex.column}
  padding: ${theme.size(2)};
  min-height: ${theme.size(44)};
`;

const Row = styled.li`
  ${theme.flex.alignCenter.gap("related")}
  padding: ${theme.size(2)} ${theme.size(2)};
  border-radius: ${theme.radius.md};
  --flash: ${theme.color.brand.alpha(14)};
  animation: ${flash} 900ms ${theme.motion.easing.out};
  ${theme.state.hover(theme.color.sunken.alpha(50).asBg)}

  &[data-done] span {
    ${theme.color.textSecondary.asColor}
    text-decoration: line-through;
  }
`;

const Check = styled.button`
  ${theme.flex.center}
  flex-shrink: 0;
  width: ${theme.size(5)};
  height: ${theme.size(5)};
  border-radius: ${theme.radius.full};
  border: 1.5px solid ${theme.color.borderControl};
  cursor: pointer;
  ${theme.icon.size(theme.size(3))}
  ${theme.state.focusRing}

  [data-done] > & {
    ${theme.color.brand.asSurface}
    border-color: ${theme.color.brand};
  }
`;

const RowTitle = styled.span`
  flex: 1;
  min-width: 0;
  ${theme.type.body.ellipsis}
`;

const Remove = styled.button`
  ${theme.flex.center}
  width: ${theme.size(6)};
  height: ${theme.size(6)};
  border-radius: ${theme.radius.md};
  opacity: 0;
  cursor: pointer;
  ${theme.color.textSecondary.asColor}
  ${theme.icon.size(theme.size(3.5))}
  ${theme.motion.transition("opacity")}

  li:hover > &,
  &:focus-visible {
    opacity: 1;
  }
`;

const AddForm = styled.form`
  ${theme.flex.alignCenter.gap("inline")}
  padding: 0 ${theme.size(3)} ${theme.size(3)};
`;

const AddInput = styled.input`
  flex: 1;
  min-width: 0;
  ${theme.field.sm.height.paddingX.radius}
  border: 1px solid ${theme.color.borderControl};
  ${theme.type.body}
  ${theme.effects.outlineHidden}
  ${theme.state.focusRing}
`;

const DeviceFooter = styled.div`
  ${theme.flex.alignCenter.justifyBetween}
  padding: ${theme.size(1.5)} ${theme.size(2)};
  border-top: 1px solid ${theme.color.border};
`;

const Controls = styled.div`
  ${theme.flex.wrap.alignCenter.justifyCenter.gap("inline")}
  ${theme.type.caption.secondary}
`;

const Segmented = styled.div`
  ${theme.flex.inline}
  padding: 2px;
  border-radius: ${theme.radius.md};
  ${theme.color.sunken.asBg}
`;

const SegmentButton = styled.button`
  padding: ${theme.size(1)} ${theme.size(2.5)};
  border-radius: ${theme.radius.sm};
  ${theme.type.caption.medium}
  ${theme.color.textSecondary.asColor}
  cursor: pointer;

  &[data-active] {
    ${theme.color.canvas.asBg}
    ${theme.color.text.asColor}
    ${theme.elevation.control}
  }
`;
