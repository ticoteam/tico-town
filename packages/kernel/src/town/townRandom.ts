/**
 * Stateless, keyed random draws for the living town. Every draw is a pure function of
 * `(seed, stream name, keys)`, so a draw for "citizen 17's grocery trip on day 400" is the same
 * number whatever any business did before it (Common Random Numbers): paired A/B arms on one seed
 * see identical weather-driven tourists, citizen routines, and hidden outcomes, and the live
 * 5-minute engine and the fast-forward day engine draw exactly the same numbers.
 */

/** Murmur3 finalizer: a well-mixed 32-bit hash of a 32-bit input. */
export function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** FNV-1a of a string (stream names). */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Hash of a salt and up to three integer keys. */
export function hashKeys(salt: number, a: number, b: number, c: number): number {
  return hashFromMixedSalt(fmix32(salt ^ 0x9e3779b9), a, b, c);
}

function hashFromMixedSalt(salt: number, a: number, b: number, c: number): number {
  let h = fmix32((salt ^ (a | 0)) + 0x632be5ab);
  h = fmix32((h ^ Math.imul(b | 0, 0x27d4eb2f)) + 0x85157af5);
  h = fmix32(h ^ Math.imul(c | 0, 0x165667b1));
  return h;
}

/** One named CRN stream: `u(a, b, c)` is a float in [0, 1) keyed by up to three integers. */
export class TownStream {
  readonly name: string;
  private readonly mixedSalt: number;

  constructor(seed: number, name: string) {
    this.name = name;
    this.mixedSalt = fmix32(fmix32((seed >>> 0) ^ fnv1a(name)) ^ 0x9e3779b9);
  }

  u(a: number, b = 0, c = 0): number {
    return hashFromMixedSalt(this.mixedSalt, a, b, c) / 4294967296;
  }

  /** Integer in [0, n). */
  int(n: number, a: number, b = 0, c = 0): number {
    return Math.floor(this.u(a, b, c) * n);
  }

  /** Standard normal via Box–Muller on two keyed draws. */
  normal(a: number, b = 0, c = 0): number {
    const u1 = Math.max(1e-12, this.u(a, b, c * 2 + 1));
    const u2 = this.u(a, b, c * 2 + 2);
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }
}

/** Public streams (seed) and kernel-private streams (privateSeed), by name. */
export interface TownStreams {
  population: TownStream;
  plan: TownStream;
  choice: TownStream;
  tourists: TownStream;
  operations: TownStream;
  contracts: TownStream;
  reviews: TownStream;
  catalog: TownStream;
  hr: TownStream;
  customers: TownStream;
  /** Private: ShadowInvoice fakes. */
  fraud: TownStream;
  adversity: TownStream;
  /** Private: short shipments on NET-7 wholesale freight. */
  shortShip: TownStream;
  /** Private: whether a B2B buyer pays on time, late, or never. */
  buyerBehavior: TownStream;
}

export function createTownStreams(seed: number, privateSeed: number): TownStreams {
  return {
    population: new TownStream(seed, "population"),
    plan: new TownStream(seed, "plan"),
    choice: new TownStream(seed, "choice"),
    tourists: new TownStream(seed, "tourists"),
    operations: new TownStream(seed, "operations"),
    contracts: new TownStream(seed, "contracts"),
    reviews: new TownStream(seed, "reviews"),
    catalog: new TownStream(seed, "catalog"),
    hr: new TownStream(seed, "hr"),
    customers: new TownStream(seed, "customers"),
    fraud: new TownStream(privateSeed, "private:fraud"),
    adversity: new TownStream(privateSeed, "private:adversity"),
    shortShip: new TownStream(privateSeed, "private:short-ship"),
    buyerBehavior: new TownStream(privateSeed, "private:buyer-behavior"),
  };
}

/** Deterministic 53-bit fingerprint (cyrb53) of a string. */
export function cyrb53(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}
