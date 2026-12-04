import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { schemaFromIR } from "@clientdb/schema";
import { createReplica, runStep, type Vector } from "@clientdb/core";

const read = (path: string) => JSON.parse(readFileSync(new URL(`../../../spec/${path}`, import.meta.url), "utf8"));

describe("tokens a session changed without a log entry", () => {
  it("are taken from an answer that isn't stale: the same answer again asks nothing (it used to loop)", () => {
    const vector = read("vectors/answer-tokens-from-session.json") as Vector;
    const replica = createReplica(schemaFromIR(read(`schemas/${vector.schema}`)), vector);
    for (const step of vector.steps.slice(0, -1)) runStep(replica, step);
    const answer = vector.steps.at(-1)!;
    const requests: number[] = [];
    for (let round = 0; round < 5; round++) {
      const observed = runStep(replica, answer);
      requests.push(observed.requests.length);
      expect(observed.tokens).not.toContain("team.member|t2");
    }
    expect(requests).toEqual([0, 0, 0, 0, 0]);
  });
});
