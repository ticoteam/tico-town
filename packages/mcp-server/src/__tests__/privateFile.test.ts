import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writePrivateFileAtomic } from "../index.js";

describe("writePrivateFileAtomic (S6)", () => {
  it("replaces a world-readable file with an owner-only 0600 file and leaves no staging file", () => {
    const dir = mkdtempSync(join(tmpdir(), "tico-town-private-"));
    const path = join(dir, "tokens.json");
    writeFileSync(path, "old");
    chmodSync(path, 0o644);

    writePrivateFileAtomic(path, '{"sunny-squeeze":"secret"}\n');
    expect(readFileSync(path, "utf8")).toBe('{"sunny-squeeze":"secret"}\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["tokens.json"]);

    writePrivateFileAtomic(join(dir, "replay.json"), "{}\n");
    expect(statSync(join(dir, "replay.json")).mode & 0o777).toBe(0o600);
  });

  it("cleans up its staging file when the target cannot be written", () => {
    const dir = mkdtempSync(join(tmpdir(), "tico-town-private-"));
    expect(() => writePrivateFileAtomic(join(dir, "missing-dir", "out.json"), "x")).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });
});
