// Append-only usage ledger in JSON Lines. One line per event.
// Only counts and names are written: never prompts, answers, keys or tokens.
//
// A paid request writes two lines: a "reserve" line (its worst-case cost) before it goes
// upstream, and a "request" line with the same `rid` when it is done. If the proxy stops
// in between (crash, power loss), the reserve line has no partner and is counted at its
// worst-case cost, so spending is never lost.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { join } from "node:path";

const FIELDS = [
  "ts", "type", "rid", "project", "member", "provider", "model", "servedModel", "answeredModel", "route", "status",
  "input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "costNano", "savedNano", "estimated", "reason", "ms",
];

// A lock file that the running proxy has not touched for this long is stale
// (the proxy touches it every LOCK_REFRESH_MS). This also covers a reused process ID.
export const LOCK_STALE_MS = 2 * 60 * 1000;
const LOCK_REFRESH_MS = 30 * 1000;

/** Make a value safe to print in one log line or one Markdown table cell. */
export function safeText(v, max = 200) {
  return String(v)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .slice(0, max);
}

/** Keep only known fields with safe types, so nothing unexpected reaches the file. */
export function cleanRecord(rec) {
  const out = {};
  for (const k of FIELDS) {
    const v = rec[k];
    if (v === undefined || v === null) continue;
    if (typeof v === "number" || typeof v === "boolean") out[k] = v;
    else out[k] = safeText(v);
  }
  return out;
}

/**
 * Turn raw ledger lines into finished requests: a reserve line with a matching request line
 * is dropped; a reserve line without one becomes an estimated request at its worst-case cost.
 * `openRids` are reservations of this running proxy that are still in flight (kept out).
 */
export function effectiveRecords(records, openRids = new Set()) {
  const settled = new Set();
  for (const r of records) if (r.type === "request" && r.rid) settled.add(r.rid);
  const out = [];
  for (const r of records) {
    if (r.type !== "reserve") {
      out.push(r);
      continue;
    }
    if (settled.has(r.rid) || openRids.has(r.rid)) continue;
    out.push({ ...r, type: "request", route: r.route ?? "upstream", estimated: true, reason: "not settled (proxy stopped)" });
  }
  return out;
}

export class Ledger {
  constructor(dir) {
    this.dir = dir;
    this.file = join(dir, "ledger.jsonl");
    this.lockFile = join(dir, "proxy.lock");
    this.locked = false;
    this.fd = null;
    this.lockTimer = null;
  }

  ensureDir() {
    mkdirSync(this.dir, { recursive: true });
  }

  /** Stop two proxies from writing one ledger: their caps would not see each other. */
  lock() {
    this.ensureDir();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.lockFile, "wx");
        writeSync(fd, String(process.pid));
        closeSync(fd);
        this.locked = true;
        this.lockTimer = setInterval(() => this.#touchLock(), LOCK_REFRESH_MS);
        this.lockTimer.unref();
        this.repair();
        return;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        const pid = Number.parseInt(readFileSync(this.lockFile, "utf8"), 10);
        let fresh = false;
        try {
          fresh = Date.now() - statSync(this.lockFile).mtimeMs < LOCK_STALE_MS;
        } catch {
          /* removed meanwhile */
        }
        if (fresh && Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
          throw new Error(`Another llm-cost-guard (pid ${pid}) is using ${this.dir}. Stop it first, or use another dataDir.`);
        }
        try {
          unlinkSync(this.lockFile); // stale lock from a process that is gone or stopped refreshing
        } catch {
          /* already gone */
        }
      }
    }
    throw new Error(`Could not lock ${this.lockFile}`);
  }

  #touchLock() {
    try {
      const now = new Date();
      utimesSync(this.lockFile, now, now);
    } catch {
      /* ignore */
    }
  }

  unlock() {
    if (this.lockTimer) clearInterval(this.lockTimer);
    this.lockTimer = null;
    if (this.fd !== null) {
      closeSync(this.fd);
      this.fd = null;
    }
    if (!this.locked) return;
    try {
      unlinkSync(this.lockFile);
    } catch {
      /* already gone */
    }
    this.locked = false;
  }

  /** If a crash cut the last line, end it, so the next record starts on its own line. */
  repair() {
    if (!existsSync(this.file)) return;
    const size = statSync(this.file).size;
    if (size === 0) return;
    const fd = openSync(this.file, "r+");
    try {
      const last = Buffer.alloc(1);
      const bytesRead = readSync(fd, last, 0, 1, size - 1);
      if (bytesRead === 1 && last[0] !== 0x0a) {
        writeSync(fd, "\n", size);
        fsyncSync(fd);
      }
    } finally {
      closeSync(fd);
    }
  }

  /** Append one record and flush it to disk, so a crash right after cannot lose it. */
  append(rec) {
    if (this.fd === null) {
      this.ensureDir();
      this.repair();
      this.fd = openSync(this.file, "a");
    }
    writeSync(this.fd, JSON.stringify(cleanRecord(rec)) + "\n");
    fsyncSync(this.fd);
  }

  /** All records. Broken lines (for example a cut last line) are skipped. */
  read() {
    if (!existsSync(this.file)) return [];
    const out = [];
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r && typeof r === "object") out.push(r);
      } catch {
        /* skip */
      }
    }
    return out;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}
