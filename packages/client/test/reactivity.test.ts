import { describe, expect, it } from "vitest";
import { signals } from "@clientdb/client";

describe("built-in signals", () => {
  it("caches computeds and recomputes only when a source changes", () => {
    const a = signals.atom();
    let value = 1;
    let runs = 0;
    const c = signals.computed(() => {
      runs++;
      a.report();
      return value * 2;
    });
    expect(c.get()).toBe(2);
    expect(c.get()).toBe(2);
    expect(runs).toBe(1);
    value = 2;
    a.changed();
    expect(c.get()).toBe(4);
    expect(runs).toBe(2);
  });

  it("does not re-run effects when an intermediate computed value is unchanged", () => {
    const a = signals.atom();
    let value = 1;
    const parity = signals.computed(() => {
      a.report();
      return value % 2;
    });
    let effectRuns = 0;
    const dispose = signals.effect(() => {
      parity.get();
      effectRuns++;
    });
    expect(effectRuns).toBe(1);
    value = 3;
    a.changed();
    expect(effectRuns).toBe(1);
    value = 4;
    a.changed();
    expect(effectRuns).toBe(2);
    dispose();
    value = 5;
    a.changed();
    expect(effectRuns).toBe(2);
  });

  it("batches effect runs", () => {
    const a = signals.atom();
    const b = signals.atom();
    let runs = 0;
    signals.effect(() => {
      a.report();
      b.report();
      runs++;
    });
    signals.batch(() => {
      a.changed();
      b.changed();
    });
    expect(runs).toBe(2);
  });

  it("supports untracked reads, isTracking and observation hooks", () => {
    const events: string[] = [];
    const a = signals.atom("a", { onObserved: () => events.push("observed"), onUnobserved: () => events.push("unobserved") });
    let runs = 0;
    expect(signals.isTracking()).toBe(false);
    const dispose = signals.effect(() => {
      runs++;
      expect(signals.isTracking()).toBe(true);
      signals.untracked(() => a.report());
    });
    a.changed();
    expect(runs).toBe(1);
    dispose();
    const dispose2 = signals.effect(() => a.report());
    dispose2();
    expect(events).toEqual(["observed", "unobserved"]);
  });
});
