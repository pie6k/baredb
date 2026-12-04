import { describe, expect, it } from "vitest";
import { SCENARIOS, runHistory, runScenario, type Variant } from "../src";

/**
 * The fast slice of the simulator (the full run is `yarn sim --histories 10000000`): every scripted scenario and a
 * few thousand random histories pass, and each deliberately broken rule is caught, which shows the simulator can
 * see the bug class each rule of docs/sync-architecture.md prevents.
 */

/** Seeds of histories that once broke the design (each fixed by a rule of the spec): they must keep passing. */
const REGRESSIONS = [77, 174, 502, 737, 1043, 1562, 1868, 1904, 1996, 3169, 3645, 7760, 9251, 15203, 23228, 33642, 45453, 46839, 121022, 142676, 524912, 710377, 1399151, 1459927, 1781479, 2300598, 4132302, 5219326, 6433944, 6955133, 595, 61656, 2123469, 2554001, 2627431, 2771822, 3172844, 4494790, 5737023, 6650198, 7719972, 7953034, 9212133, 120232818, 123586321, 125001756, 169298683, 1363, 105, 210311250, 220037695, 241906526, 246119414, 248990110];

function firstViolation(variant: Variant, seeds: number | readonly number[]): string | null {
  for (const name of Object.keys(SCENARIOS)) {
    const error = runScenario(name, variant);
    if (error) return `${name}: ${error}`;
  }
  const list = typeof seeds === "number" ? Array.from({ length: seeds }, (_, index) => index + 1) : seeds;
  for (const seed of list) {
    const result = runHistory({ seed, variant });
    if (!result.ok) return `seed ${seed}: ${result.error}`;
  }
  return null;
}

describe("sync simulator", () => {
  it.each(Object.keys(SCENARIOS))("scenario %s holds every invariant", (name) => {
    expect(runScenario(name)).toBeNull();
  });

  it("3,000 random histories hold every invariant", () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 3_000; seed++) {
      const result = runHistory({ seed });
      if (!result.ok) failures.push(`seed ${seed}: ${result.error}`);
    }
    expect(failures).toEqual([]);
  });

  it("every history that once broke the design passes", () => {
    expect(REGRESSIONS.map((seed) => runHistory({ seed })).filter((result) => !result.ok).map((result) => `seed ${result.seed}: ${result.error}`)).toEqual([]);
  });

  // Each broken rule, alone or with the rule that backs it up, is caught within a small budget.
  it.each<[Variant, number | readonly number[]]>([
    ["noTombstones", 200],
    ["noSubtreeOnAppear", 200],
    ["mergeAcrossTokens+firstOldOnly", 0],
    ["noRoutingRefresh", [286224]],
    ["noReplaySince", 0],
    ["noLazyRevalidateOnGain", 1_000],
    ["greatestFixpoint", [3942]],
    ["applyStalePlanAnswers", 4_000],
    ["noLazyAccessInvalidation", 4_000],
    ["sendTimeOnly+noRoutingRefresh+sendTimeVisibility", [7760]],
    ["newFromCurrent+noRoutingRefresh+sendTimeVisibility", [7760]],
    ["noConditionRefresh+noRoutingRefresh", 0],
    ["noKeyParentInterest+noLazyAccessInvalidation", 0],
    ["firstOldOnly", 0],
    ["staticInterest", 0],
    ["applyPreTokenAnswers+noEvaluationTombstones", [1595]],
    ["noEvaluationTombstones", [5969]],
    ["answersAheadOfStream", [2627431]],
    ["tokensOnlyAtCursor", [1363]],
    ["noSessionDelta", [37]],
    ["tokensFromServerOnly", [210000029]],
    ["edgeKeysFromCurrent", [246119414]],
    ["tokensPositionedByNewHead", [13]],
  ])("catches the broken variant %s", (variant, seeds) => {
    expect(firstViolation(variant, seeds)).not.toBeNull();
  });
});
