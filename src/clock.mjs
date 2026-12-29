// Virtual timers. A timer still fires after all work that can run before it, but nobody waits for real: when the process
// has nothing else to do, the clock jumps to the next timer. Date and performance.now jump with it.
import { installCrypto } from './crypto.mjs';

const real = { setTimeout: globalThis.setTimeout, setImmediate: globalThis.setImmediate, now: performance.now.bind(performance), Date: globalThis.Date };
const QUIET_TURNS = 4;

export function createClock() {
  let timers = new Map(), seq = 0, offset = 0, watching = false, busy = 0, quietMs = 1, epoch = 0;
  const now = () => real.now() + offset;
  const add = (fn, ms, args, every) => { const id = ++seq; timers.set(id, { id, at: now() + Math.max(0, Number(ms) || 0), fn, args, every }); watch(); return id; };
  const clear = id => { timers.delete(Number(id)); };
  const next = () => { let first = null; for (const t of timers.values()) if (!first || t.at < first.at || (t.at === first.at && t.id < first.id)) first = t; return first; };
  function fire(t) {
    if (t.every !== undefined) t.at = now() + Math.max(1, t.every); else timers.delete(t.id);
    t.fn(...t.args);
  }
  function watch() {
    if (watching) return;
    watching = true;
    const mine = epoch;
    let turns = 0, since = real.now(), seen = seq;
    const look = () => {
      if (mine !== epoch) return;
      const t = next();
      if (!t) { watching = false; return; }
      if (busy || seen !== seq) { turns = 0; since = real.now(); seen = seq; }
      const due = t.at <= now(), quiet = ++turns >= QUIET_TURNS && real.now() - since >= quietMs;
      if (due || quiet) {
        if (!due) offset += t.at - now();
        turns = 0; since = real.now(); seen = seq;
        try { fire(t); } finally { real.setImmediate(look); }
      } else real.setImmediate(look);
    };
    real.setImmediate(look);
  }
  // Native work that the event loop does outside JavaScript. While it runs, the clock must not jump.
  const track = p => { busy++; const end = () => { busy--; }; p.then(end, end); return p; };
  installCrypto(track);
  const slow = Native => class extends Native { constructor(...a) { super(...a); quietMs = 40; } };

  class VirtualDate extends real.Date { constructor(...a) { if (a.length) super(...a); else super(real.Date.now() + offset); } static now() { return Math.floor(real.Date.now() + offset); } }
  // `Date()` without new and `x.constructor === Date` keep working through the proxy.
  const DateProxy = new Proxy(real.Date, { construct: (T, a, N) => (a.length ? Reflect.construct(T, a, N === DateProxy ? T : N) : new real.Date(VirtualDate.now())), apply: () => new real.Date(VirtualDate.now()).toString(), get: (T, k) => (k === 'now' && nowOverride === null ? VirtualDate.now : k === 'now' ? nowOverride : T[k]), set: (T, k, v) => { if (k === 'now') nowOverride = v; else T[k] = v; return true; }, defineProperty: (T, k, d) => { if (k === 'now') { nowOverride = d.value; return true; } return Reflect.defineProperty(T, k, d); } });
  let nowOverride = null;

  return {
    Date: DateProxy,
    install() {
      Object.assign(globalThis, { setTimeout: (fn, ms, ...a) => add(fn, ms, a), setInterval: (fn, ms, ...a) => add(fn, ms, a, Math.max(1, Number(ms) || 0)), clearTimeout: clear, clearInterval: clear, Date: DateProxy, CompressionStream: slow(CompressionStream), DecompressionStream: slow(DecompressionStream) });
      performance.now = now;
    },
    reset() { timers = new Map(); offset = 0; watching = false; busy = 0; quietMs = 1; nowOverride = null; epoch++; },
    skipped: () => offset,
    /** A D1 write takes at least 1 ms, so two writes never share a timestamp. Code that sorts by time depends on it. */
    afterWrite() { offset += 1; },
  };
}
export const realTimers = real;
