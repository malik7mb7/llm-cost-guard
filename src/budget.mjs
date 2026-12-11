// Spending caps per project with reservations.
//
// Before a request goes upstream, its worst-case cost is reserved. The check and the
// reservation happen in one synchronous step, so with Node's single thread two
// concurrent requests can never both pass a check that only one of them fits.
// When the answer is done, the reservation is replaced by the real cost.

import { usdToNano } from "./money.mjs";

export function dayKey(date) {
  return date.toISOString().slice(0, 10);
}

export function monthKey(date) {
  return date.toISOString().slice(0, 7);
}

export class Budget {
  #caps = new Map(); // project -> { monthly, daily } in nano-dollars (daily may be null)
  #spent = new Map(); // "project|YYYY-MM" or "project|YYYY-MM-DD" -> nano
  #reserved = new Map(); // project -> { month: Map<key, nano>, day: Map<key, nano> }
  #open = new Map(); // reservation id -> { project, nano, month, day }
  #nextId = 1;

  constructor(projects) {
    for (const [name, p] of Object.entries(projects)) {
      this.#caps.set(name, {
        monthly: usdToNano(p.monthlyUsd),
        daily: p.dailyUsd === undefined || p.dailyUsd === null ? null : usdToNano(p.dailyUsd),
      });
    }
  }

  #add(key, nano) {
    this.#spent.set(key, (this.#spent.get(key) ?? 0) + nano);
  }

  /** Count spending from the ledger (on start). `at` is the record's Date. */
  record(project, nano, at) {
    this.#add(`${project}|${monthKey(at)}`, nano);
    this.#add(`${project}|${dayKey(at)}`, nano);
  }

  #reservedFor(project, kind, key) {
    return this.#reserved.get(project)?.[kind].get(key) ?? 0;
  }

  #bumpReserved(project, kind, key, nano) {
    let r = this.#reserved.get(project);
    if (!r) {
      r = { month: new Map(), day: new Map() };
      this.#reserved.set(project, r);
    }
    const v = (r[kind].get(key) ?? 0) + nano;
    if (v <= 0) r[kind].delete(key);
    else r[kind].set(key, v);
  }

  /** Spent, reserved and cap for the current month and day. */
  state(project, now = new Date()) {
    const caps = this.#caps.get(project);
    const m = monthKey(now);
    const d = dayKey(now);
    return {
      monthSpent: this.#spent.get(`${project}|${m}`) ?? 0,
      monthReserved: this.#reservedFor(project, "month", m),
      monthCap: caps?.monthly ?? 0,
      daySpent: this.#spent.get(`${project}|${d}`) ?? 0,
      dayReserved: this.#reservedFor(project, "day", d),
      dayCap: caps?.daily ?? null,
    };
  }

  /** Money left before the tighter of the two caps, counting open reservations. */
  remaining(project, now = new Date()) {
    const s = this.state(project, now);
    let left = s.monthCap - s.monthSpent - s.monthReserved;
    if (s.dayCap !== null) left = Math.min(left, s.dayCap - s.daySpent - s.dayReserved);
    return Math.max(0, left);
  }

  /**
   * Reserve `nano` for a request. Synchronous on purpose (see top of file).
   * Returns { ok: true, id } or { ok: false, reason, remaining }.
   */
  reserve(project, nano, now = new Date()) {
    if (!this.#caps.has(project)) return { ok: false, reason: "unknown project", remaining: 0 };
    const s = this.state(project, now);
    if (s.monthSpent + s.monthReserved + nano > s.monthCap) {
      return { ok: false, reason: "monthly cap", remaining: this.remaining(project, now) };
    }
    if (s.dayCap !== null && s.daySpent + s.dayReserved + nano > s.dayCap) {
      return { ok: false, reason: "daily cap", remaining: this.remaining(project, now) };
    }
    const id = this.#nextId++;
    const month = monthKey(now);
    const day = dayKey(now);
    this.#bumpReserved(project, "month", month, nano);
    this.#bumpReserved(project, "day", day, nano);
    this.#open.set(id, { project, nano, month, day });
    return { ok: true, id };
  }

  /** Close a reservation and charge the real cost to the period it was made in. */
  settle(id, actualNano) {
    const r = this.#open.get(id);
    if (!r) return;
    this.#open.delete(id);
    this.#bumpReserved(r.project, "month", r.month, -r.nano);
    this.#bumpReserved(r.project, "day", r.day, -r.nano);
    if (actualNano > 0) {
      this.#add(`${r.project}|${r.month}`, actualNano);
      this.#add(`${r.project}|${r.day}`, actualNano);
    }
  }

  get openReservations() {
    return this.#open.size;
  }
}
