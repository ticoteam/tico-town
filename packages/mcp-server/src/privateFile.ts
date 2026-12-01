import { randomBytes } from "node:crypto";
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Writes `content` to `path` as an owner-only (0600) file. A fresh staging file is created
 * exclusively, then renamed over `path`, so an existing file's looser mode is never inherited.
 */
export function writePrivateFileAtomic(path: string, content: string): void {
  const staging = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(staging, "wx", 0o600);
  try {
    writeFileSync(fd, content, "utf8");
    closeSync(fd);
    renameSync(staging, path);
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
    rmSync(staging, { force: true });
    throw err;
  }
}
