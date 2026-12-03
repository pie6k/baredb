import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client";
import { issueId, memberOf, teamId, type Dataset } from "./dataset";
import { Histogram, now } from "./histogram";
import type { Stamp, WriterReport } from "./messages";

/**
 * One writer process: the app's own writes, made with Prisma Client the way tRPC routes or server actions make
 * them, at an open-loop target rate (writes are issued on schedule, not when the previous one returns). Each
 * write puts a key (`~<writer>.<n>`) into a text field and reports its commit time, so clients can measure
 * commit → visible. The capture triggers hand every write to clientdb.
 */
const url = process.env.DATABASE_URL!;
const dataset = JSON.parse(process.env.DATASET!) as Dataset;
const writer = Number(process.env.WRITER ?? 0);
const maxInFlight = Number(process.env.MAX_IN_FLIGHT ?? 64);

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: Number(process.env.POOL_MAX ?? 16) }) });
const statuses = ["BACKLOG", "TODO", "IN_PROGRESS", "DONE", "CANCELED"] as const;
const random = (count: number) => Math.floor(Math.random() * count);

let sequence = 0;
let rate = 0;
let scheduleStart = now();
let issued = 0;
let inFlight = 0;
let stamps: Stamp[] = [];
let latency = new Histogram();
let done = 0;
let failed = 0;
let behind = 0;
const created = new Map<number, string[]>();

/** One app write; resolves with the key it wrote. */
async function write(): Promise<Stamp> {
  const team = random(dataset.activeTeams);
  const key = `~${writer}.${sequence++}`;
  const own = created.get(team) ?? [];
  const issue = own.length && Math.random() < 0.2 ? own[random(own.length)]! : issueId(team, 1 + random(dataset.issuesPerTeam));
  const roll = Math.random();
  if (roll < 0.55) {
    await prisma.issue.update({ where: { id: issue }, data: { title: `${key} Fix the flaky sync test`, status: statuses[random(statuses.length)] } });
    return { key, model: "issue", id: issue, team, at: 0 };
  }
  if (roll < 0.85) {
    const comment = await prisma.comment.create({ data: { issueId: issue, authorId: memberOf(team), body: `${key} Looks good to me` } });
    return { key, model: "comment", id: comment.id, team, at: 0 };
  }
  if (roll < 0.95) {
    const row = await prisma.issue.create({ data: { teamId: teamId(team), number: 1_000_000 + sequence, title: `${key} New issue`, creatorId: memberOf(team) } });
    if (own.length < 1000) created.set(team, [...own, row.id]);
    return { key, model: "issue", id: row.id, team, at: 0 };
  }
  const [, comment] = await prisma.$transaction([
    prisma.issue.update({ where: { id: issue }, data: { title: `${key} Assigned`, assigneeId: memberOf(team), priority: random(4) } }),
    prisma.comment.create({ data: { issueId: issue, authorId: memberOf(team), body: `${key} Assigned to me` } }),
  ]);
  return { key, model: "comment", id: comment.id, team, at: 0 };
}

function issue() {
  inFlight++;
  const started = now();
  write().then(
    (written) => {
      const at = now();
      latency.record(at - started);
      stamps.push({ ...written, at });
      done++;
    },
    (error: Error) => {
      failed++;
      if (failed < 5) console.error(`writer ${writer}:`, error.message);
    },
  ).finally(() => {
    inFlight--;
  });
}

setInterval(() => {
  if (rate <= 0) return;
  const due = Math.floor(((now() - scheduleStart) / 1000) * rate);
  while (issued < due) {
    if (inFlight >= maxInFlight) {
      // Saturated: the database can't keep up with the schedule; skipped writes show as a lower achieved rate.
      behind += due - issued;
      issued = due;
      break;
    }
    issued++;
    issue();
  }
}, 2);

setInterval(() => {
  if (stamps.length === 0) return;
  process.send?.({ t: "stamps", stamps });
  stamps = [];
}, 10);

process.on("message", async (message: { t: string; rate?: number }) => {
  if (message.t === "rate") {
    rate = message.rate!;
    scheduleStart = now();
    issued = 0;
  } else if (message.t === "report") {
    const report: WriterReport = { t: "report", done, failed, behind, inFlight, latency: latency.serialize() };
    process.send?.(report);
    latency = new Histogram();
    done = 0;
    failed = 0;
    behind = 0;
  } else if (message.t === "stop") {
    rate = 0;
    await prisma.$disconnect();
    process.exit(0);
  }
});

await prisma.$connect();
process.send?.({ t: "ready" });
