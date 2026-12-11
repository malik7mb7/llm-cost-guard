// Fair queue for one shared Ollama machine.
// At most `maxConcurrent` requests run at once, and at most `memberMaxRunning` of them for
// one member. Waiting requests are served round-robin by member, and one member may hold
// at most `memberMaxWaiting` places in the queue, so one busy member cannot starve the others.

export class QueueFullError extends Error {
  constructor(message = "The shared Ollama queue is full") {
    super(message);
    this.code = "QUEUE_FULL";
  }
}

export class FairQueue {
  #running = 0;
  #runningBy = new Map(); // member -> running count
  #waiting = new Map(); // member -> array of waiters
  #order = []; // members with waiters, in round-robin order
  #size = 0;

  constructor({ maxConcurrent = 1, maxQueue = 64, memberMaxRunning = maxConcurrent, memberMaxWaiting = maxQueue } = {}) {
    this.maxConcurrent = maxConcurrent;
    this.maxQueue = maxQueue;
    this.memberMaxRunning = Math.max(1, Math.min(memberMaxRunning, maxConcurrent));
    this.memberMaxWaiting = memberMaxWaiting;
  }

  get running() {
    return this.#running;
  }

  get waiting() {
    return this.#size;
  }

  #canRun(member) {
    return this.#running < this.maxConcurrent && (this.#runningBy.get(member) ?? 0) < this.memberMaxRunning;
  }

  #start(member) {
    this.#running++;
    this.#runningBy.set(member, (this.#runningBy.get(member) ?? 0) + 1);
    return this.#releaser(member);
  }

  /**
   * Wait for a slot. Resolves to a release() function that must be called once.
   * Rejects with QueueFullError, or with the signal's reason if it aborts while waiting.
   */
  acquire(member, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
    // Start now if there is room, this member has nobody waiting, and no waiting member could
    // take the slot instead (others may wait only because they are at their own limit).
    if (this.#canRun(member) && !this.#waiting.has(member) && !this.#anyRunnable()) return Promise.resolve(this.#start(member));
    if (this.#size >= this.maxQueue) return Promise.reject(new QueueFullError());
    if ((this.#waiting.get(member)?.length ?? 0) >= this.memberMaxWaiting) {
      return Promise.reject(new QueueFullError("You already have the most requests allowed in the shared Ollama queue"));
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          this.#remove(member, waiter);
          reject(signal.reason ?? new Error("aborted"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      let list = this.#waiting.get(member);
      if (!list) {
        list = [];
        this.#waiting.set(member, list);
        this.#order.push(member);
      }
      list.push(waiter);
      this.#size++;
    });
  }

  #anyRunnable() {
    return this.#order.some((m) => this.#canRun(m));
  }

  #releaser(member) {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#running--;
      const n = (this.#runningBy.get(member) ?? 1) - 1;
      if (n <= 0) this.#runningBy.delete(member);
      else this.#runningBy.set(member, n);
      this.#next();
    };
  }

  #remove(member, waiter) {
    const list = this.#waiting.get(member);
    if (!list) return;
    const i = list.indexOf(waiter);
    if (i === -1) return;
    list.splice(i, 1);
    this.#size--;
    if (list.length === 0) {
      this.#waiting.delete(member);
      this.#order.splice(this.#order.indexOf(member), 1);
    }
  }

  #next() {
    while (this.#running < this.maxConcurrent) {
      const i = this.#order.findIndex((m) => this.#canRun(m));
      if (i === -1) return;
      const member = this.#order.splice(i, 1)[0];
      const list = this.#waiting.get(member);
      const waiter = list.shift();
      this.#size--;
      if (list.length) this.#order.push(member); // to the back: round-robin
      else this.#waiting.delete(member);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.resolve(this.#start(member));
    }
  }
}
