import {
  appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, rmdirSync, truncateSync, writeSync,
} from "node:fs";
import { dirname } from "node:path";
import type { Flow } from "./index.js";

type Entry = { at: string; event: string; flow: Flow };

/**
 * Persistence port. The live deployment should implement this over OpenClaw TaskFlow
 * (`expectedRevision` maps to `Flow.revision`); `FlowJournal` is the local prototype
 * and audit log. See README "State ownership".
 */
export interface FlowStore {
  latest(): Flow | undefined;
  append(event: string, next: Flow, expectedRevision: number | null): void;
}

type Scan = { entries: Entry[]; validBytes: number; tail: string };

/** Append-only local checkpoint log with an exclusive per-flow writer lock. */
export class FlowJournal implements FlowStore {
  constructor(private readonly path: string) {}

  /**
   * Split into valid entries and an unparseable/unterminated tail. Only the final
   * line may be torn (a crash mid-write); corruption earlier in the file fails closed.
   */
  private scan(): Scan {
    if (!existsSync(this.path)) return { entries: [], validBytes: 0, tail: "" };
    const raw = readFileSync(this.path, "utf8");
    const entries: Entry[] = [];
    let offset = 0;
    while (offset < raw.length) {
      const nl = raw.indexOf("\n", offset);
      const end = nl === -1 ? raw.length : nl;
      const line = raw.slice(offset, end);
      const parsed = line.trim() ? tryParse(line) : undefined;
      if (line.trim() && !parsed) {
        if (nl !== -1 && raw.slice(nl + 1).trim()) throw new Error("journal corrupted before final line");
        return { entries, validBytes: Buffer.byteLength(raw.slice(0, offset)), tail: raw.slice(offset) };
      }
      if (parsed) entries.push(parsed);
      offset = nl === -1 ? raw.length : nl + 1;
      if (nl === -1 && parsed) {
        // complete JSON but missing newline: valid entry, repair adds the terminator
        return { entries, validBytes: Buffer.byteLength(raw), tail: "" };
      }
    }
    return { entries, validBytes: Buffer.byteLength(raw), tail: "" };
  }

  latest(): Flow | undefined {
    return this.scan().entries.at(-1)?.flow;
  }

  /** Quarantine a torn tail and restore a newline-terminated file. Caller holds the lock. */
  private repair(): void {
    const { validBytes, tail } = this.scan();
    const raw = readFileSync(this.path, "utf8");
    if (tail) {
      appendFileSync(`${this.path}.quarantine`, `${new Date().toISOString()}\t${JSON.stringify(tail)}\n`);
      truncateSync(this.path, validBytes);
      appendFileSync(`${this.path}.recovery.log`, `${new Date().toISOString()} quarantined ${Buffer.byteLength(tail)} torn tail bytes\n`);
    } else if (raw.length > 0 && !raw.endsWith("\n")) {
      appendFileSync(this.path, "\n");
    }
  }

  append(event: string, next: Flow, expectedRevision: number | null): void {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true });
    const lockPath = `${this.path}.lock`;
    // A stale lock after a crash requires inspection; fail closed instead of
    // assuming another controller is dead and dispatching duplicate work.
    mkdirSync(lockPath);
    try {
      const created = !existsSync(this.path);
      if (!created) this.repair();
      const current = this.latest();
      if ((current?.revision ?? null) !== expectedRevision) {
        throw new Error("journal revision conflict");
      }
      if (next.revision !== (expectedRevision ?? -1) + 1) {
        throw new Error("nonsequential flow revision");
      }
      const fd = openSync(this.path, "a");
      try {
        writeSync(fd, JSON.stringify({ at: new Date().toISOString(), event, flow: next } satisfies Entry) + "\n");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (created) fsyncDir(dir);
    } finally {
      rmdirSync(lockPath);
    }
  }
}

function tryParse(line: string): Entry | undefined {
  try {
    const value = JSON.parse(line) as Entry;
    return value && typeof value === "object" && value.flow && typeof value.flow.revision === "number" ? value : undefined;
  } catch {
    return undefined;
  }
}

function fsyncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
