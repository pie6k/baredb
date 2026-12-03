/**
 * Summarizes `--cpu-prof` profiles (`PROFILE=1 yarn bench:scale` writes them): the functions with the most
 * self time, and per source file.
 *
 *   node --import tsx bench/scale/profile.ts bench/results/scale/profiles/<label>/*.cpuprofile
 */
import { readFileSync } from "node:fs";

interface ProfileNode {
  readonly id: number;
  readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number };
}

interface Profile {
  readonly nodes: readonly ProfileNode[];
  readonly samples: readonly number[];
  readonly timeDeltas: readonly number[];
}

const top = Number(process.env.TOP ?? 25);

for (const file of process.argv.slice(2)) {
  const profile = JSON.parse(readFileSync(file, "utf8")) as Profile;
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const byFunction = new Map<string, number>();
  const byFile = new Map<string, number>();
  let total = 0;
  profile.samples.forEach((id, index) => {
    const micros = profile.timeDeltas[index] ?? 0;
    total += micros;
    const frame = nodes.get(id)!.callFrame;
    const source = frame.url.replace(/^file:\/\//, "").replace(/.*\/(packages|node_modules)\//, "$1/") || "(native)";
    const name = `${frame.functionName || "(anonymous)"}  ${source}:${frame.lineNumber + 1}`;
    byFunction.set(name, (byFunction.get(name) ?? 0) + micros);
    byFile.set(source, (byFile.get(source) ?? 0) + micros);
  });
  const print = (title: string, entries: Map<string, number>) => {
    console.log(`\n${title}`);
    for (const [name, micros] of [...entries].sort((a, b) => b[1] - a[1]).slice(0, top)) {
      console.log(`${((micros / total) * 100).toFixed(1).padStart(5)}%  ${(micros / 1000).toFixed(0).padStart(7)} ms  ${name}`);
    }
  };
  console.log(`${file}: ${(total / 1e6).toFixed(1)} s sampled`);
  print("self time by function", byFunction);
  print("self time by file", byFile);
}
