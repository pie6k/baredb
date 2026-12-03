import { describe, expect, it } from "vitest";
import { SCENARIOS, runHistory, runScenario, type Variant } from "../src";

/**
 * The fast slice of the simulator (the full run is `yarn sim --histories 10000000`): every scripted scenario and a
 * few thousand random histories pass, and each deliberately broken rule is caught, which shows the simulator can
 * see the bug class each rule of docs/sync-architecture.md prevents.
 */

function firstViolation(variant: Variant, seeds: number): string | null {
  for (const name of Object.keys(SCENARIOS)) {
    const error = runScenario(name, variant);
    if (error) return `${name}: ${error}`;
  }
  for (let seed = 1; seed <= seeds; seed++) {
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

  // Each broken rule, alone or with the rule that backs it up, is caught within a small budget.
  it.each<[Variant, number]>([
    ["noTombstones", 200],
    ["noSubtreeOnAppear", 200],
    ["mergeAcrossTokens+firstOldOnly", 0],
    ["noRoutingRefresh", 0],
    ["noReplaySince", 0],
    ["noLazyRevalidateOnGain", 1_000],
    ["greatestFixpoint", 2_000],
    ["applyStalePlanAnswers", 4_000],
    ["noLazyAccessInvalidation", 4_000],
    ["sendTimeOnly+noRoutingRefresh", 0],
    ["newFromCurrent+noRoutingRefresh", 0],
    ["noConditionRefresh+noRoutingRefresh", 0],
    ["noKeyParentInterest+noLazyAccessInvalidation", 0],
    ["firstOldOnly", 0],
    ["staticInterest", 0],
  ])("catches the broken variant %s", (variant, seeds) => {
    expect(firstViolation(variant, seeds)).not.toBeNull();
  });
});
