import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

/** JSON.stringify replacer that rejects values JSON would silently drop or mangle. */
function strictJson(_key: string, value: unknown): unknown {
  switch (typeof value) {
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`ReplyCache input contains non-finite number ${value}.`);
      break;
    case "bigint":
    case "function":
    case "symbol":
      throw new TypeError(`ReplyCache input contains a ${typeof value}.`);
    case "object":
      if (value !== null && !Array.isArray(value)) {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
          throw new TypeError(`ReplyCache input contains a non-plain object (${proto?.constructor?.name}).`);
        }
      }
      break;
  }
  return value;
}

/** Recursively sorts object keys of a parsed JSON value. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === "object" && value !== null) {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source)
        .sort()
        .map((key) => [key, sortKeys(source[key])]),
    );
  }
  return value;
}

/** Validates `value` as JSON (Dates become ISO strings via toJSON) and returns it with sorted keys. */
function canonicalJson(value: unknown): string {
  const json = JSON.stringify(value, strictJson);
  if (json === undefined) throw new TypeError("ReplyCache input is not JSON-serializable.");
  return JSON.stringify(sortKeys(JSON.parse(json)));
}

export interface ReplyCacheFile<T = unknown> {
  version: 1;
  entries: Record<string, T>;
}

/**
 * Deterministic input-keyed cache for model replies. Keys are the sha256 of the
 * canonical JSON of `{ modelId, input }`, so a replayed run with the same inputs costs $0.
 */
export class ReplyCache<T = unknown> {
  private readonly entries = new Map<string, T>();
  private readonly inFlight = new Map<string, Promise<T>>();
  hits = 0;
  misses = 0;

  static key(modelId: string, input: unknown): string {
    return createHash("sha256").update(canonicalJson({ modelId, input })).digest("hex");
  }

  get size(): number {
    return this.entries.size;
  }

  get(modelId: string, input: unknown): T | undefined {
    return this.entries.get(ReplyCache.key(modelId, input));
  }

  set(modelId: string, input: unknown, reply: T): void {
    this.entries.set(ReplyCache.key(modelId, input), reply);
  }

  /**
   * Returns the cached reply, or calls `fn` once and stores its reply. Concurrent calls
   * for the same key share one `fn` call. Counts hits and misses; failures are not cached.
   */
  getOrCompute(modelId: string, input: unknown, fn: () => T | Promise<T>): Promise<T> {
    const key = ReplyCache.key(modelId, input);
    if (this.entries.has(key)) {
      this.hits += 1;
      return Promise.resolve(this.entries.get(key) as T);
    }
    const pending = this.inFlight.get(key);
    if (pending) {
      this.hits += 1;
      return pending;
    }
    this.misses += 1;
    const promise = Promise.resolve()
      .then(fn)
      .then((reply) => {
        this.entries.set(key, reply);
        return reply;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, promise);
    return promise;
  }

  toJSON(): ReplyCacheFile<T> {
    return { version: 1, entries: Object.fromEntries(this.entries) };
  }

  saveToFile(path: string): void {
    writeFileSync(path, `${JSON.stringify(this.toJSON(), null, 2)}\n`);
  }

  static loadFromFile<T = unknown>(path: string): ReplyCache<T> {
    const file = JSON.parse(readFileSync(path, "utf8")) as ReplyCacheFile<T>;
    if (file.version !== 1 || typeof file.entries !== "object" || file.entries === null) {
      throw new Error(`Unsupported reply cache file: ${path}`);
    }
    const cache = new ReplyCache<T>();
    for (const [key, reply] of Object.entries(file.entries)) cache.entries.set(key, reply);
    return cache;
  }
}
