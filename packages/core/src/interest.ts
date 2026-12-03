import type { AnySchema, ModelMeta } from "@clientdb/schema";
import type { Interest, InterestFilter, SyncAction } from "./protocol";

/**
 * Interest-scoped delivery (`spec/protocol.md`, "Interest"): a client with lazy models tells the server which of
 * their rows it keeps, as a Bloom filter of interest keys, and the server leaves every other row change of those
 * models out of its pulls and packets. False positives only cost bytes (the client ignores rows it doesn't keep);
 * there are no false negatives.
 *
 * Keys: `model` (the client holds the whole model), `model\0field\0value` for a complete load of a load key and
 * for every held row (`model\0id\0<id>`).
 */

const SEPARATOR = "\u0000";
/** Bits per key and hash functions: about 0.8% false positives. */
const BITS_PER_KEY = 10;
const HASHES = 7;
const MIN_BYTES = 32;

/** The text of a load key value in an interest key; null for values that have none (null, non-integer numbers, objects). */
export function interestValue(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isSafeInteger(value) ? String(value) : null;
  if (typeof value === "boolean") return value ? "true" : "false";
  return null;
}

export function wholeModelKey(model: string): string {
  return model;
}

/** The interest key of `(model, field = value)`; null when the value has no text (see `interestValue`). */
export function loadInterestKey(model: string, field: string, value: unknown): string | null {
  const text = interestValue(value);
  return text === null ? null : `${model}${SEPARATOR}${field}${SEPARATOR}${text}`;
}

const encoder = new TextEncoder();

/** 32-bit FNV-1a over the key's UTF-8 bytes. */
function fnv1a(key: string): number {
  let hash = 0x811c9dc5;
  for (const byte of encoder.encode(key)) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash >>> 0;
}

/** MurmurHash3's finalizer: the second hash of double hashing, from the first. */
function mix(hash: number): number {
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

function* bitIndexes(key: string, hashes: number, bits: number): Generator<number> {
  const first = fnv1a(key);
  const second = (mix(first) | 1) >>> 0;
  for (let i = 0; i < hashes; i++) yield ((first + Math.imul(i, second)) >>> 0) % bits;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** A Bloom filter holding `keys`, sized for them. */
export function buildInterestFilter(keys: readonly string[]): InterestFilter {
  const bytes = new Uint8Array(Math.max(MIN_BYTES, Math.ceil((keys.length * BITS_PER_KEY) / 8)));
  const bits = bytes.length * 8;
  for (const key of keys) for (const index of bitIndexes(key, HASHES, bits)) bytes[index >>> 3]! |= 1 << (index & 7);
  return { bits: toBase64(bytes), hashes: HASHES };
}

/** A parsed interest filter: `has(key)` is true for every key it was built from (and rarely for others). */
export class InterestSet {
  private readonly bytes: Uint8Array;
  private readonly size: number;

  constructor(private readonly filter: InterestFilter) {
    this.bytes = fromBase64(filter.bits);
    this.size = this.bytes.length * 8;
  }

  has(key: string): boolean {
    for (const index of bitIndexes(key, this.filter.hashes, this.size)) if ((this.bytes[index >>> 3]! & (1 << (index & 7))) === 0) return false;
    return true;
  }
}

/** Sync ids (`"<sequence>-<nonce>"`, or `"0"`) by their sequence number. */
export function positionSequence(position: string): number {
  const dash = position.indexOf("-");
  return Number(dash === -1 ? position : position.slice(0, dash));
}

/** The earlier of two positions (either may be null). */
export function earlierPosition(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return positionSequence(b) < positionSequence(a) ? b : a;
}

export class InterestError extends Error {}

/**
 * Decides, on the server, which row actions a client's interest keeps: every action of a model the interest doesn't
 * list, and of a listed model the upserts and deletes whose row matches a key (`spec/protocol.md`, "Interest").
 * Throws `InterestError` for a malformed interest.
 */
export class InterestMatcher {
  private readonly models: ReadonlySet<string>;
  private readonly set: InterestSet;

  constructor(
    private readonly schema: AnySchema,
    readonly interest: Interest,
  ) {
    if (typeof interest !== "object" || interest === null || !Array.isArray(interest.models) || typeof interest.filter !== "object" || interest.filter === null) {
      throw new InterestError("interest must be { models, filter: { bits, hashes }, from? }");
    }
    const { bits, hashes } = interest.filter;
    if (typeof bits !== "string" || bits.length === 0 || !Number.isInteger(hashes) || hashes < 1 || hashes > 32) throw new InterestError("interest.filter must be { bits: base64, hashes: 1–32 }");
    if (interest.from !== undefined && typeof interest.from !== "string") throw new InterestError("interest.from must be a sync id");
    try {
      this.set = new InterestSet(interest.filter);
    } catch {
      throw new InterestError("interest.filter.bits must be base64");
    }
    this.models = new Set(interest.models.filter((model) => typeof model === "string" && Object.hasOwn(schema.meta, model)));
  }

  /** Whether the client keeps this action (actions other than row upserts and deletes always reach it). */
  matches(action: SyncAction): boolean {
    if (action.type !== "upsert" && action.type !== "delete") return true;
    if (!this.models.has(action.model)) return true;
    if (this.set.has(wholeModelKey(action.model))) return true;
    if (this.set.has(`${action.model}${SEPARATOR}id${SEPARATOR}${action.id}`)) return true;
    if (action.type === "delete") return false;
    return rowMatches(this.schema.meta[action.model]!, action.row, this.set);
  }
}

function rowMatches(meta: ModelMeta, row: readonly unknown[], set: InterestSet): boolean {
  for (const field of meta.loadKeys) {
    if (field === "id") continue;
    const key = loadInterestKey(meta.name, field, row[meta.fieldIndex[field]!]);
    if (key !== null && set.has(key)) return true;
  }
  return false;
}
