// Append-only usage ledger in JSON Lines. One line per event.
// Only counts and names are written: never prompts, answers, keys or tokens.
//
// A paid request writes two lines: a "reserve" line (its worst-case cost) before it goes
// upstream, and a "request" line with the same `rid` when it is done. If the proxy stops
// in between (crash, power loss), the reserve line has no partner and is counted at its
// worst-case cost, so spending is never lost.
//
// One file per calendar month (UTC), `ledger-YYYY-MM.jsonl`, chosen by the record's time. Readers
// ask only for the months they need, so start-up time and memory do not grow with the years.
// A `ledger.jsonl` written by version 0.1.0 is still read.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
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

const MONTH_FILE_RE = /^ledger-(\d{4}-\d{2})\.jsonl$/;

/** "YYYY-MM" (UTC) of an ISO time string or a Date; the current month when it cannot be read. */
export function monthOf(t) {
  if (typeof t === "string" && /^\d{4}-\d{2}-/.test(t)) return t.slice(0, 7);
  const d = t instanceof Date && !Number.isNaN(t.getTime()) ? t : new Date();
  return d.toISOString().slice(0, 7);
}

export class Ledger {
  constructor(dir) {
    this.dir = dir;
    this.legacyFile = join(dir, "ledger.jsonl");
    // The file of the month written last (the current month until the first append).
    this.file = join(dir, `ledger-${monthOf(new Date())}.jsonl`);
    this.lockFile = join(dir, "proxy.lock");
    this.locked = false;
    this.lockContent = null;
    this.fd = null;
    this.fdFile = null;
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
        const content = `${process.pid} ${randomBytes(8).toString("hex")}`;
        writeSync(fd, content);
        closeSync(fd);
        this.locked = true;
        this.lockContent = content;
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
      this.fdFile = null;
    }
    if (!this.locked) return;
    this.locked = false;
    // Remove the lock only while it is still ours: after a stale-lock takeover it belongs to
    // the new proxy.
    let current = null;
    try {
      current = readFileSync(this.lockFile, "utf8");
    } catch {
      return; // already gone
    }
    if (current !== this.lockContent) return;
    try {
      unlinkSync(this.lockFile);
    } catch {
      /* already gone */
    }
  }

  /** If a crash cut the last line of a file, end it, so the next record starts on its own line. */
  repair(file = this.file) {
    if (!existsSync(file)) return;
    const size = statSync(file).size;
    if (size === 0) return;
    const fd = openSync(file, "r+");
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
    const file = join(this.dir, `ledger-${monthOf(rec.ts)}.jsonl`);
    if (this.fd !== null && this.fdFile !== file) {
      closeSync(this.fd);
      this.fd = null;
    }
    if (this.fd === null) {
      this.ensureDir();
      this.repair(file);
      this.fd = openSync(file, "a");
      this.fdFile = file;
      this.file = file;
    }
    writeSync(this.fd, JSON.stringify(cleanRecord(rec)) + "\n");
    fsyncSync(this.fd);
  }

  /**
   * Records of the month files from the month of `since` (a Date) on, plus the 0.1.0 file;
   * all months when `since` is not given. Broken lines (for example a cut last line) are skipped.
   */
  read({ since } = {}) {
    const from = since ? monthOf(since) : "";
    let months = [];
    try {
      months = readdirSync(this.dir).map((f) => MONTH_FILE_RE.exec(f)?.[1]).filter((m) => m && m >= from).sort();
    } catch {
      /* no folder yet */
    }
    const out = [];
    for (const file of [this.legacyFile, ...months.map((m) => join(this.dir, `ledger-${m}.jsonl`))]) {
      if (!existsSync(file)) continue;
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          if (r && typeof r === "object") out.push(r);
        } catch {
          /* skip */
        }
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
