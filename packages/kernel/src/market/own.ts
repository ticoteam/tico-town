/**
 * Per-entity dictionaries are plain JSON objects keyed by ids that agents and specs choose, so a key
 * like "constructor" must never read through to Object.prototype.
 */
export function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** The own value at `key`, created with `make()` when missing. */
export function ownOrSet<T>(record: Record<string, T>, key: string, make: () => T): T {
  return Object.hasOwn(record, key) ? record[key] : (record[key] = make());
}
