import { interestHash, type InterestChange } from "@clientdb/core";

/** The interest fields of a pull. */
export interface InterestFields {
  readonly interest?: unknown;
  readonly interestHash?: unknown;
  readonly interestChange?: unknown;
}

/**
 * The interest sets of recent pulls, by client, so a pull can name its set by hash or send a change of it. Least
 * recently used sets go first once the sets hold more than `maxAddresses` addresses together.
 */
export class InterestCache {
  private readonly sets = new Map<string, { readonly hash: string; readonly addresses: ReadonlySet<string> }>();
  private size = 0;

  constructor(private readonly maxAddresses = 2_000_000) {}

  /** The pull's addresses; undefined: it has no interest (every change); "unknown": it named a set this cache lacks. */
  resolve(client: string, fields: InterestFields): readonly string[] | undefined | "unknown" {
    const hash = typeof fields.interestHash === "string" ? fields.interestHash : null;
    if (Array.isArray(fields.interest)) {
      const addresses = new Set(fields.interest.filter((address): address is string => typeof address === "string"));
      this.store(client, hash ?? interestHash(addresses), addresses);
      return [...addresses];
    }
    if (hash === null) return undefined;
    const cached = this.sets.get(client);
    const change = interestChange(fields.interestChange);
    if (!cached) return "unknown";
    if (!change) {
      if (cached.hash !== hash) return "unknown";
      this.store(client, hash, cached.addresses);
      return [...cached.addresses];
    }
    if (cached.hash !== change.baseHash) return "unknown";
    const addresses = new Set(cached.addresses);
    for (const address of change.remove) addresses.delete(address);
    for (const address of change.add) addresses.add(address);
    if (interestHash(addresses) !== hash) {
      this.forget(client);
      return "unknown";
    }
    this.store(client, hash, addresses);
    return [...addresses];
  }

  private store(client: string, hash: string, addresses: ReadonlySet<string>) {
    this.forget(client);
    this.sets.set(client, { hash, addresses });
    this.size += addresses.size;
    for (const [key, entry] of this.sets) {
      if (this.size <= this.maxAddresses || key === client) break;
      this.sets.delete(key);
      this.size -= entry.addresses.size;
    }
  }

  private forget(client: string) {
    const entry = this.sets.get(client);
    if (!entry) return;
    this.sets.delete(client);
    this.size -= entry.addresses.size;
  }
}

function interestChange(value: unknown): InterestChange | null {
  if (!value || typeof value !== "object") return null;
  const { baseHash, add, remove } = value as Record<string, unknown>;
  if (typeof baseHash !== "string" || !Array.isArray(add) || !Array.isArray(remove)) return null;
  const strings = (list: unknown[]) => list.filter((address): address is string => typeof address === "string");
  return { baseHash, add: strings(add), remove: strings(remove) };
}
