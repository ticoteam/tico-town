/** Mulberry32 step: a float in [0, 1) plus the advanced state. Pure, so replays stay identical. */
export function nextRandom(rngState: number): { value: number; state: number } {
  const state = (rngState + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { value: ((t ^ (t >>> 14)) >>> 0) / 4294967296, state };
}

/** Spreads a small integer seed into a 32-bit PRNG state. */
export function seedToRngState(seed: number): number {
  return Math.imul(seed | 0, 0x9e3779b1) >>> 0;
}
