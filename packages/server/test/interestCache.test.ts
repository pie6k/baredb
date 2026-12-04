import { describe, expect, it } from "vitest";
import { interestHash } from "@clientdb/core";
import { InterestCache } from "../src/interestCache";

describe("interest cache", () => {
  it("hashes a set whatever its order", () => {
    expect(interestHash(["a:1", "b.x=2", "c:*"])).toBe(interestHash(["c:*", "a:1", "b.x=2"]));
    expect(interestHash(["a:1"])).not.toBe(interestHash(["a:2"]));
    expect(interestHash([])).toBe("0.0000000000000000");
  });

  it("resolves a whole set, its hash, and a change of it; unknown hashes and mismatched changes ask for the set", () => {
    const cache = new InterestCache();
    expect(cache.resolve("c", {})).toBeUndefined();
    expect(cache.resolve("c", { interestHash: "1.x" })).toBe("unknown");
    expect(cache.resolve("c", { interest: ["a:1", "a:2"], interestHash: interestHash(["a:1", "a:2"]) })).toEqual(["a:1", "a:2"]);
    expect(cache.resolve("c", { interestHash: interestHash(["a:1", "a:2"]) })).toEqual(["a:1", "a:2"]);
    const next = interestHash(["a:2", "a:3"]);
    expect(cache.resolve("c", { interestHash: next, interestChange: { baseHash: interestHash(["a:1", "a:2"]), add: ["a:3"], remove: ["a:1"] } })).toEqual(["a:2", "a:3"]);
    expect(cache.resolve("c", { interestHash: next, interestChange: { baseHash: "stale", add: [], remove: [] } })).toBe("unknown");
    expect(cache.resolve("c", { interestHash: "0.bad", interestChange: { baseHash: next, add: ["a:9"], remove: [] } })).toBe("unknown");
    expect(cache.resolve("c", { interestHash: next })).toBe("unknown");
  });

  it("drops the least recently used sets past its address budget", () => {
    const cache = new InterestCache(3);
    cache.resolve("first", { interest: ["a:1", "a:2"] });
    cache.resolve("second", { interest: ["b:1"] });
    cache.resolve("first", { interestHash: interestHash(["a:1", "a:2"]) });
    cache.resolve("third", { interest: ["c:1"] });
    expect(cache.resolve("second", { interestHash: interestHash(["b:1"]) })).toBe("unknown");
    expect(cache.resolve("first", { interestHash: interestHash(["a:1", "a:2"]) })).toEqual(["a:1", "a:2"]);
  });
});
