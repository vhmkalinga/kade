// Hybrid logical clock.
//
// A stamp is "<wall ms, 15 digits>:<counter, 5 digits>:<node>". The fixed-width
// encoding means plain string comparison gives the clock's total order, which is
// what every last-writer-wins decision in the state model relies on. The node
// part makes stamps unique across replicas, so a stamp doubles as an op id.

const WALL_DIGITS = 15;
const COUNTER_DIGITS = 5;
const MAX_COUNTER = 10 ** COUNTER_DIGITS - 1;
const STAMP_RE = /^(\d{15}):(\d{5}):([a-z0-9.]{4,48})$/;

export class ClockError extends Error {}

/** @param {string} stamp */
export function parseStamp(stamp) {
  const m = typeof stamp === 'string' ? STAMP_RE.exec(stamp) : null;
  if (!m) throw new ClockError(`invalid stamp: ${String(stamp).slice(0, 80)}`);
  return { wall: Number(m[1]), counter: Number(m[2]), node: m[3] };
}

export function isStamp(stamp) {
  return typeof stamp === 'string' && STAMP_RE.test(stamp);
}

/** @param {{wall:number, counter:number, node:string}} t */
export function formatStamp({ wall, counter, node }) {
  return `${String(wall).padStart(WALL_DIGITS, '0')}:${String(counter).padStart(COUNTER_DIGITS, '0')}:${node}`;
}

export function compareStamps(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export class Clock {
  /**
   * @param {string} node replica id, [a-z0-9.]
   * @param {{ now?: () => number, last?: string | null, maxDriftMs?: number }} [opts]
   */
  constructor(node, { now = () => Date.now(), last = null, maxDriftMs = 24 * 60 * 60 * 1000 } = {}) {
    if (!/^[a-z0-9.]{4,48}$/.test(node)) throw new ClockError(`invalid node id: ${node}`);
    this.node = node;
    this.now = now;
    this.maxDriftMs = maxDriftMs;
    this.wall = 0;
    this.counter = 0;
    if (last) {
      const t = parseStamp(last);
      this.wall = t.wall;
      this.counter = t.counter;
    }
  }

  /** Stamp for a new local event. */
  tick() {
    const phys = this.now();
    if (phys > this.wall) {
      this.wall = phys;
      this.counter = 0;
    } else {
      this.counter += 1;
    }
    this.#checkCounter();
    return formatStamp({ wall: this.wall, counter: this.counter, node: this.node });
  }

  /** Merge a stamp seen on a remote op so later local stamps sort after it. */
  receive(stamp) {
    const remote = parseStamp(stamp);
    const phys = this.now();
    if (remote.wall - phys > this.maxDriftMs) {
      throw new ClockError(`remote clock is ${remote.wall - phys} ms ahead (limit ${this.maxDriftMs})`);
    }
    const wall = Math.max(phys, this.wall, remote.wall);
    if (wall === this.wall && wall === remote.wall) {
      this.counter = Math.max(this.counter, remote.counter) + 1;
    } else if (wall === this.wall) {
      this.counter += 1;
    } else if (wall === remote.wall) {
      this.counter = remote.counter + 1;
    } else {
      this.counter = 0;
    }
    this.wall = wall;
    this.#checkCounter();
  }

  /** Latest stamp this clock has issued or seen, for persistence. */
  snapshot() {
    return formatStamp({ wall: this.wall, counter: this.counter, node: this.node });
  }

  #checkCounter() {
    if (this.counter > MAX_COUNTER) throw new ClockError('clock counter overflow');
  }
}
