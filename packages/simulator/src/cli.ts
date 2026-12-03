import { availableParallelism } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { runHistory } from "./history";
import { SCENARIOS, runScenario } from "./scenarios";
import type { Variant } from "./variants";

/**
 * `yarn sim [--histories N] [--start S] [--workers W] [--variant V] [--trace SEED]`: runs the seeded scenarios, then
 * N random histories (seeds S…S+N-1) across worker threads, and prints violations with the seed to reproduce them.
 */

interface Job {
  readonly start: number;
  readonly count: number;
  readonly variant: Variant;
}
interface Report {
  readonly histories: number;
  readonly failures: { seed: number; error: string }[];
  readonly actions: number;
  readonly messages: number;
  readonly txns: number;
  readonly faults: number;
}

function runJob(job: Job): Report {
  const report = { histories: 0, failures: [] as { seed: number; error: string }[], actions: 0, messages: 0, txns: 0, faults: 0 };
  for (let seed = job.start; seed < job.start + job.count; seed++) {
    const result = runHistory({ seed, variant: job.variant });
    report.histories++;
    report.actions += result.stats.actions;
    report.messages += result.stats.messages;
    report.txns += result.stats.txns;
    if (result.stats.faults) report.faults++;
    if (!result.ok && report.failures.length < 20) report.failures.push({ seed, error: result.error! });
    if (report.histories % 100_000 === 0) parentPort?.postMessage({ progress: 100_000 });
  }
  return report;
}

if (!isMainThread) {
  parentPort!.postMessage({ report: runJob(workerData as Job) });
} else {
  const args = process.argv.slice(2);
  const option = (name: string, fallback: string) => {
    const index = args.indexOf(`--${name}`);
    return index === -1 ? fallback : args[index + 1]!;
  };
  const variant = option("variant", "correct") as Variant;
  const trace = option("trace", "");
  if (trace) {
    const result = runHistory({ seed: Number(trace), variant, trace: true });
    console.log(result.ok ? "ok" : result.error);
    console.log((result.trace ?? []).join("\n"));
    process.exit(result.ok ? 0 : 1);
  }
  const histories = Number(option("histories", "100000"));
  const start = Number(option("start", "1"));
  const workers = Number(option("workers", String(availableParallelism())));
  const scenarioFailures = Object.keys(SCENARIOS).flatMap((name) => {
    const error = runScenario(name, variant);
    return error ? [`${name}: ${error}`] : [];
  });
  console.log(`scenarios: ${Object.keys(SCENARIOS).length - scenarioFailures.length}/${Object.keys(SCENARIOS).length} pass${scenarioFailures.length ? `\n  ${scenarioFailures.join("\n  ")}` : ""}`);
  const started = Date.now();
  const per = Math.ceil(histories / workers);
  let done = 0;
  const reports = await Promise.all(
    Array.from({ length: workers }, (_, index) => {
      const job: Job = { start: start + index * per, count: Math.max(0, Math.min(per, histories - index * per)), variant };
      return new Promise<Report>((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: job, execArgv: ["--import", "tsx"] });
        worker.on("message", (message: { progress?: number; report?: Report }) => {
          if (message.progress) {
            done += message.progress;
            process.stdout.write(`\r${done.toLocaleString()} / ${histories.toLocaleString()} histories, ${Math.round((Date.now() - started) / 1000)} s`);
          }
          if (message.report) resolve(message.report);
        });
        worker.on("error", reject);
      });
    }),
  );
  const total = reports.reduce((sum, report) => ({
    histories: sum.histories + report.histories,
    failures: [...sum.failures, ...report.failures],
    actions: sum.actions + report.actions,
    messages: sum.messages + report.messages,
    txns: sum.txns + report.txns,
    faults: sum.faults + report.faults,
  }));
  const seconds = (Date.now() - started) / 1000;
  console.log(`\nvariant ${variant}: ${total.histories.toLocaleString()} histories in ${seconds.toFixed(0)} s (${workers} workers)`);
  console.log(`  ${total.txns.toLocaleString()} transactions, ${total.actions.toLocaleString()} log actions, ${total.messages.toLocaleString()} messages delivered, ${total.faults.toLocaleString()} histories with missed captures`);
  console.log(`  violations: ${total.failures.length}${total.failures.length ? "" : " ✓"}`);
  for (const failure of total.failures.slice(0, 20)) console.log(`  seed ${failure.seed}: ${failure.error}`);
  process.exit(total.failures.length || scenarioFailures.length ? 1 : 0);
}
