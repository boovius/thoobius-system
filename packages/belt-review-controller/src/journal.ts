import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, rmdirSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { Flow } from "./index.js";

type Entry = { at: string; event: string; flow: Flow };

/** Append-only local checkpoint log with an exclusive per-flow writer lock. */
export class FlowJournal {
  constructor(private readonly path: string) {}

  latest(): Flow | undefined {
    if (!existsSync(this.path)) return undefined;
    const lines = readFileSync(this.path, "utf8").trim().split("\n").filter(Boolean);
    const last = lines.at(-1);
    return last ? (JSON.parse(last) as Entry).flow : undefined;
  }

  append(event: string, next: Flow, expectedRevision: number | null): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const lockPath = `${this.path}.lock`;
    // A stale lock after a crash requires inspection; fail closed instead of
    // assuming another controller is dead and dispatching duplicate work.
    mkdirSync(lockPath);
    try {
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
    } finally {
      rmdirSync(lockPath);
    }
  }
}
