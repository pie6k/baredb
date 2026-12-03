/**
 * Revalidation digests (`spec/protocol.md`, "Revalidation"): a client sends, per item, a digest of the
 * server-confirmed rows it holds there; the server computes the same over its answer and replies `same` when they
 * match. A digest is the XOR of a 64-bit FNV-1a hash per row of `model`, `id` and the row's canonical encoding, so
 * it doesn't depend on row order.
 *
 * Canonical encoding of a row (values in schema field order, as on the wire): a JSON array whose object keys are
 * sorted, with every hidden restricted field written as `~` (not a JSON value, so no value encodes the same).
 * Decimals are strings and timestamps epoch milliseconds, as on the wire.
 */

const encoder = new TextEncoder();
const TWO_32 = 4294967296;

export const EMPTY_DIGEST = "0000000000000000";

function canonical(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.keys(value as object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The canonical encoding of a wire row's fields; `hidden` names the restricted fields the viewer can't read. */
export function canonicalRow(fieldNames: readonly string[], row: readonly unknown[], hidden: readonly string[] | null | undefined): string {
  const parts: string[] = [];
  for (let index = 0; index < fieldNames.length; index++) parts.push(hidden?.includes(fieldNames[index]!) ? "~" : canonical(row[index]));
  return `[${parts.join(",")}]`;
}

/** 64-bit FNV-1a over the UTF-8 bytes of `text`, as two 32-bit halves. */
function fnv1a64(text: string): [number, number] {
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  for (const byte of encoder.encode(text)) {
    lo ^= byte;
    // × 0x100000001b3 = × 2^40 + × 0x1b3, modulo 2^64.
    const low = (lo >>> 0) * 0x1b3;
    const carry = Math.floor(low / TWO_32);
    const high = (hi >>> 0) * 0x1b3 + carry + (lo >>> 0) * 256;
    lo = low % TWO_32;
    hi = high % TWO_32;
  }
  return [hi >>> 0, lo >>> 0];
}

/** The hash one row contributes to a digest. */
export function rowHash(model: string, id: string, encoded: string): [number, number] {
  return fnv1a64(`${model}\u0000${id}\u0000${encoded}`);
}

/** Accumulates row hashes into a digest. */
export class Digest {
  private hi = 0;
  private lo = 0;

  add(model: string, id: string, encoded: string): this {
    const [hi, lo] = rowHash(model, id, encoded);
    this.hi = (this.hi ^ hi) >>> 0;
    this.lo = (this.lo ^ lo) >>> 0;
    return this;
  }

  toString(): string {
    return this.hi.toString(16).padStart(8, "0") + this.lo.toString(16).padStart(8, "0");
  }
}
