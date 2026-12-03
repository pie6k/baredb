import { describe, expect, it } from "vitest";
import { Digest, EMPTY_DIGEST, canonicalRow } from "../src/digest";

describe("revalidation digests", () => {
  it("matches the reference 64-bit FNV-1a", () => {
    // FNV-1a 64 of "a" is af63dc4c8601ec8c; a digest of one row hashes model ‖ NUL ‖ id ‖ NUL ‖ encoding.
    const reference = (text: string) => {
      let hash = 0xcbf29ce484222325n;
      for (const byte of new TextEncoder().encode(text)) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
      return hash.toString(16).padStart(16, "0");
    };
    expect(reference("a")).toBe("af63dc4c8601ec8c");
    const encoded = canonicalRow(["id", "title"], ["i1", "Hello ✓"], null);
    expect(new Digest().add("issue", "i1", encoded).toString()).toBe(reference(`issue\u0000i1\u0000${encoded}`));
  });

  it("doesn't depend on row order, and cancels a row added twice", () => {
    const one = new Digest().add("issue", "a", "[1]").add("issue", "b", "[2]").toString();
    const two = new Digest().add("issue", "b", "[2]").add("issue", "a", "[1]").toString();
    expect(one).toBe(two);
    expect(new Digest().add("issue", "a", "[1]").add("issue", "a", "[1]").toString()).toBe(EMPTY_DIGEST);
  });

  it("encodes rows canonically: sorted object keys, a marker for hidden fields", () => {
    expect(canonicalRow(["id", "data"], ["x", { b: 1, a: [true, null] }], null)).toBe('["x",{"a":[true,null],"b":1}]');
    expect(canonicalRow(["id", "note"], ["x", null], ["note"])).toBe('["x",~]');
    expect(canonicalRow(["id", "note"], ["x", null], null)).toBe('["x",null]');
  });
});
