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

  it("reactions report changes without re-running, and keep their reads observed until re-tracked or disposed", () => {
    const events: string[] = [];
    const first = signals.atom("first", { onObserved: () => events.push("first observed"), onUnobserved: () => events.push("first unobserved") });
    const second = signals.atom("second", { onObserved: () => events.push("second observed"), onUnobserved: () => events.push("second unobserved") });
    let invalidations = 0;
    let runs = 0;
    const reaction = signals.reaction(() => {
      invalidations++;
    });
    const value = reaction.track(() => {
      runs++;
      first.report();
      return "rendered";
    });
    expect(value).toBe("rendered");
    first.changed();
    first.changed();
    expect({ invalidations, runs }).toEqual({ invalidations: 2, runs: 1 });
    expect(events).toEqual(["first observed"]);
    reaction.track(() => {
      first.report();
      second.report();
    });
    reaction.track(() => {
      second.report();
    });
    expect(events).toEqual(["first observed", "second observed", "first unobserved"]);
    reaction.dispose();
    second.changed();
    expect(invalidations).toBe(2);
    expect(events).toEqual(["first observed", "second observed", "first unobserved", "second unobserved"]);
  });

  it("reactions through a computed are invalidated only when its value changes, and rethrow what they track", () => {
    const atom = signals.atom();
    let value = 1;
    const parity = signals.computed(() => {
      atom.report();
      return value % 2;
    });
    let invalidations = 0;
    const reaction = signals.reaction(() => {
      invalidations++;
    });
    reaction.track(() => parity.get());
    value = 3;
    atom.changed();
    expect(invalidations).toBe(0);
    value = 4;
    atom.changed();
    expect(invalidations).toBe(1);
    expect(() =>
      reaction.track(() => {
        atom.report();
        throw new Error("render failed");
      }),
    ).toThrow("render failed");
    atom.changed();
    expect(invalidations).toBe(2);
  });
});
