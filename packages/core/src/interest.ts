/**
 * A hash of an interest set that doesn't depend on order (`PullRequest.interestHash`): the address count, then the
 * sums mod 2^32 of two FNV-1a hashes (different offset bases) of each address's UTF-16 code units, in hex.
 */
export function interestHash(addresses: Iterable<string>): string {
  let count = 0;
  let first = 0;
  let second = 0;
  for (const address of addresses) {
    let a = 0x811c9dc5;
    let b = 0x050c5d1f;
    for (let i = 0; i < address.length; i++) {
      const unit = address.charCodeAt(i);
      a = Math.imul(a ^ unit, 0x01000193);
      b = Math.imul(b ^ unit, 0x01000193);
    }
    first = (first + (a >>> 0)) >>> 0;
    second = (second + (b >>> 0)) >>> 0;
    count++;
  }
  return `${count}.${first.toString(16).padStart(8, "0")}${second.toString(16).padStart(8, "0")}`;
}
