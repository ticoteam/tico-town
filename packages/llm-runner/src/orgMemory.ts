import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ORG_ROLES, redactOrgText, type OrgRole } from "@tico-town/kernel";
import { isRecord } from "./wire.js";

const MEMORY_CHARS = 1500;
const DAYS_REMEMBERED = 5;
const NOTE_CHARS = 82;

export class OrgMemory {
  private readonly days = new Map<number, Partial<Record<OrgRole, string>>>();

  constructor(private readonly secrets: readonly string[], private readonly path?: string) {}

  static async open(businessId: string, secrets: readonly string[], directory?: string): Promise<OrgMemory> {
    if (!directory) return new OrgMemory(secrets);
    if (!/^[a-z\d]+(?:-[a-z\d]+)*$/.test(businessId)) throw new Error("Invalid Joseph business ID.");
    const memory = new OrgMemory(secrets, join(directory, `${businessId}.json`));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let stored: unknown;
    try {
      stored = JSON.parse(await readFile(memory.path!, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return memory;
      throw new Error("Could not read the organization memory file.");
    }
    if (!Array.isArray(stored)) throw new Error("Invalid organization memory file.");
    for (const row of stored.slice(-DAYS_REMEMBERED)) {
      if (!Array.isArray(row) || !Number.isSafeInteger(row[0]) || row[0] < 0 || !isRecord(row[1])) continue;
      for (const role of ORG_ROLES) if (typeof row[1][role] === "string") memory.remember(row[0], role, row[1][role]);
    }
    return memory;
  }

  private trim(day: number): void {
    for (const known of this.days.keys()) if (known > day || known < day - DAYS_REMEMBERED + 1) this.days.delete(known);
  }

  remember(day: number, role: OrgRole, note: string): void {
    this.trim(day);
    const notes = this.days.get(day) ?? {};
    notes[role] = redactOrgText(note, this.secrets).replace(/\s+/g, " ").trim().slice(0, NOTE_CHARS);
    this.days.set(day, notes);
  }

  clearRoles(roles: readonly OrgRole[]): void {
    for (const [day, notes] of this.days) {
      for (const role of roles) delete notes[role];
      if (!Object.keys(notes).length) this.days.delete(day);
    }
  }

  prompt(day: number): string {
    this.trim(day);
    return [...this.days].sort(([a], [b]) => b - a).map(([when, notes]) =>
      `Day ${when}: ${ORG_ROLES.flatMap((role) => notes[role] ? [`${role} ${notes[role]}`] : []).join(" | ")}`,
    ).join("\n").slice(0, MEMORY_CHARS);
  }

  async save(): Promise<void> {
    if (!this.path) return;
    const staging = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(staging, `${JSON.stringify([...this.days])}\n`, { mode: 0o600, flag: "wx" });
      await rename(staging, this.path);
    } finally {
      await rm(staging, { force: true });
    }
  }
}
