// The part of vitest's API that runs tests, without vitest's process model. expect and vi.spyOn are vitest's own
// packages (@vitest/expect, @vitest/spy), so matchers and mocks behave exactly as they do under vitest.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { realTimers } from './clock.mjs';

const RealDate = Date;
const realClear = globalThis.clearTimeout;
const load = (require, name) => import(pathToFileURL(require.resolve(name)).href);

export async function createVitest(root, defaults, clock) {
  const fromVitest = createRequire(join(root, 'node_modules/vitest/package.json'));
  const [ex, spy] = await Promise.all([load(fromVitest, '@vitest/expect'), load(fromVitest, '@vitest/spy')]);
  const chai = await load(fromVitest, 'chai').then(m => (m.use ? m : m.default)).catch(() => ex.chai);
  chai.use(ex.JestExtend); chai.use(ex.JestChaiExpect); chai.use(ex.JestAsymmetricMatchers);
  const expect = (value, message) => { const s = ex.getState(expect); ex.setState({ assertionCalls: s.assertionCalls + 1 }, expect); return chai.expect(value, message); };
  Object.assign(expect, chai.expect);
  expect.getState = () => ex.getState(expect);
  expect.setState = s => ex.setState(s, expect);
  globalThis[ex.GLOBAL_EXPECT] = expect;
  ex.setState({ assertionCalls: 0, isExpectingAssertions: false, isExpectingAssertionsError: null, expectedAssertionsNumber: null, expectedAssertionsNumberErrorGen: null, environment: 'node' }, expect);
  expect.assertions = n => ex.setState({ expectedAssertionsNumber: n }, expect);
  expect.hasAssertions = () => ex.setState({ isExpectingAssertions: true }, expect);

  let current, options, running;
  const suite = (name, parent, mode) => ({ name, parent, mode, tasks: [], beforeAll: [], beforeEach: [], afterEach: [], afterAll: [] });
  const args = (a, b) => { const fn = typeof a === 'function' ? a : b, o = typeof a === 'function' ? b : a; return [fn, typeof o === 'number' ? { timeout: o } : o ?? {}]; };
  const modes = make => Object.assign((...a) => make(undefined, ...a), { skip: (...a) => make('skip', ...a), only: (...a) => make('only', ...a), todo: name => make('todo', name, () => {}),
    skipIf: c => (c ? (...a) => make('skip', ...a) : (...a) => make(undefined, ...a)), runIf: c => (c ? (...a) => make(undefined, ...a) : (...a) => make('skip', ...a)),
    each: rows => (name, a, b) => { const [fn, o] = args(a, b); rows.forEach((row, i) => { const v = Array.isArray(row) ? row : [row]; make(undefined, title(name, v, i), () => fn(...v), o); }); } });
  const describe = modes((mode, name, a, b) => { const [fn, o] = args(a, b), s = suite(String(name), current, o.skip ? 'skip' : mode); current.tasks.push(s); const up = current; current = s; try { const r = fn(); if (r?.then) throw new Error(`async describe is not supported: ${name}`); } finally { current = up; } });
  const it = modes((mode, name, a, b) => { const [fn, o] = args(a, b); if (o.retry || o.concurrent) throw new Error(`test option not supported: ${JSON.stringify(o)}`); current.tasks.push({ test: true, name: String(name), fn, parent: current, mode: o.skip ? 'skip' : mode, timeout: o.timeout ?? options.testTimeout }); });
  const hook = kind => (fn, timeout) => { current[kind].push({ fn, timeout: timeout ?? options.hookTimeout }); };

  let fake = null;
  const setSystemTime = t => {
    const at = new RealDate(t).getTime();
    if (fake) { fake.now = at; return; }
    fake = { now: at };
    globalThis.Date = new Proxy(RealDate, { construct: (T, a, N) => Reflect.construct(T, a.length ? a : [fake.now], N === globalThis.Date ? T : N), apply: () => new RealDate(fake.now).toString(), get: (T, k) => (k === 'now' && !Object.hasOwn(overrides, 'now') ? () => fake.now : k in overrides ? overrides[k] : T[k]), set: (T, k, v) => { overrides[k] = v; return true; }, defineProperty: (T, k, d) => { overrides[k] = d.value; return true; } });
    const overrides = {};
  };
  const vi = { fn: spy.fn, spyOn: spy.spyOn, isMockFunction: spy.isMockFunction, mocked: x => x, setSystemTime,
    restoreAllMocks() { spy.mocks.forEach(m => m.mockRestore()); return vi; }, resetAllMocks() { spy.mocks.forEach(m => m.mockReset()); return vi; }, clearAllMocks() { spy.mocks.forEach(m => m.mockClear()); return vi; },
    useFakeTimers(o) { if (!o?.toFake || o.toFake.some(k => k !== 'Date')) throw new Error("only vi.useFakeTimers({ toFake: ['Date'] }) is supported"); setSystemTime(o.now ?? Date.now()); return vi; },
    useRealTimers() { fake = null; globalThis.Date = clock.Date; return vi; }, setConfig(o) { Object.assign(options, o); } };
  const api = new Proxy({ describe, suite: describe, it, test: it, expect, vi, vitest: vi, beforeAll: hook('beforeAll'), beforeEach: hook('beforeEach'), afterEach: hook('afterEach'), afterAll: hook('afterAll'),
    onTestFinished: fn => { running.finished.push(fn); }, onTestFailed: fn => { running.onFail.push(fn); } },
    { get: (t, k) => { if (k in t || typeof k === 'symbol' || k === '__esModule' || k === 'default') return t[k]; throw new Error(`vitest.${k} is not supported by ffci`); } });

  async function timed(fn, timeout, what) {
    let timer;
    try { return await Promise.race([fn(), new Promise((_, no) => { timer = realTimers.setTimeout(() => no(new Error(`${what} timed out in ${timeout}ms`)), timeout); })]); }
    finally { realClear(timer); }
  }
  const chain = s => (s ? [...chain(s.parent), s] : []);
  const hasOnly = s => s.tasks.some(t => t.mode === 'only' || (!t.test && hasOnly(t)));
  const path = t => chain(t.parent).slice(1).map(s => s.name).concat(t.name).join(' ');

  /** Collects one file by calling load(), then runs it. storage gives push()/pop() around each suite and test. */
  async function run(load, storage) {
    options = { ...defaults };
    const rootSuite = current = suite('', null), results = [];
    await load();
    const only = hasOnly(rootSuite);
    const report = (t, status, ms = 0, error) => results.push({ name: path(t), status, ms, ...(error ? { error } : {}) });
    const all = (s, status, error) => s.tasks.forEach(t => (t.test ? report(t, status, 0, error) : all(t, status, error)));
    const runTest = async t => {
      const start = performance.now(), errors = [], suites = chain(t.parent), cleanups = [];
      running = { finished: [], onFail: [] };
      storage.push(true);
      try {
        ex.setState({ assertionCalls: 0, isExpectingAssertions: false, expectedAssertionsNumber: null, currentTestName: path(t) }, expect);
        for (const s of suites) for (const h of s.beforeEach) { const c = await timed(h.fn, h.timeout, 'beforeEach hook'); if (typeof c === 'function') cleanups.push(c); }
        const context = { expect, task: { name: t.name }, skip: () => { throw SKIP; } };
        await timed(() => t.fn(context), t.timeout, 'Test');
        const s = ex.getState(expect);
        if (s.expectedAssertionsNumber != null && s.expectedAssertionsNumber !== s.assertionCalls) throw new Error(`expected ${s.expectedAssertionsNumber} assertions, got ${s.assertionCalls}`);
        if (s.isExpectingAssertions && !s.assertionCalls) throw new Error('expected at least one assertion');
      } catch (e) { errors.push(e); }
      for (const s of suites.toReversed()) for (const h of s.afterEach.toReversed()) try { await timed(h.fn, h.timeout, 'afterEach hook'); } catch (e) { errors.push(e); }
      for (const c of cleanups.toReversed()) try { await c(); } catch (e) { errors.push(e); }
      for (const c of [...(errors.some(e => e !== SKIP) ? running.onFail : []), ...running.finished.toReversed()]) try { await c(); } catch (e) { errors.push(e); }
      storage.pop();
      const real = errors.filter(e => e !== SKIP);
      report(t, real.length ? 'failed' : errors.length ? 'skipped' : 'passed', performance.now() - start, real.length ? real.map(describeError).join('\n') : undefined);
    };
    const runSuite = async (s, active) => {
      if (s.mode === 'skip' || s.mode === 'todo') return all(s, 'skipped');
      storage.push(false);
      const cleanups = [];
      let failed;
      try { for (const h of s.beforeAll) { const c = await timed(h.fn, h.timeout, 'beforeAll hook'); if (typeof c === 'function') cleanups.push(c); } } catch (e) { failed = e; }
      if (failed) all(s, 'failed', `beforeAll: ${describeError(failed)}`);
      else for (const t of s.tasks) {
        const on = active || t.mode === 'only' || (!t.test && hasOnly(t));
        if (!t.test) { if (on) await runSuite(t, active || (t.mode === 'only' && !hasOnly(t))); else all(t, 'skipped'); }
        else if (!on || t.mode === 'skip' || t.mode === 'todo') report(t, 'skipped');
        else await runTest(t);
      }
      try { for (const h of s.afterAll.toReversed()) await timed(h.fn, h.timeout, 'afterAll hook'); for (const c of cleanups.toReversed()) await c(); }
      catch (e) { results.push({ name: `${s.name} afterAll`, status: 'failed', ms: 0, error: describeError(e) }); }
      storage.pop();
    };
    await runSuite(rootSuite, !only);
    return results;
  }
  return { api, run, configure(o) { defaults = o; }, reset() { vi.restoreAllMocks(); vi.useRealTimers(); spy.mocks.clear(); } };
}

const SKIP = Symbol('skip');
function title(name, values, i) { let n = 0; return String(name).replace(/%([sdifjo#%])/g, (_, c) => (c === '%' ? '%' : c === '#' ? String(i) : c === 'j' || c === 'o' ? JSON.stringify(values[n++]) : c === 'd' || c === 'i' || c === 'f' ? String(Number(values[n++])) : String(values[n++]))); }
export function describeError(e) {
  let text = e?.stack ?? String(e);
  if (e && 'expected' in e && 'actual' in e) text += `\n  expected: ${show(e.expected)}\n  actual:   ${show(e.actual)}`;
  return text;
}
function show(v) { try { const s = typeof v === 'string' ? v : JSON.stringify(v); return s?.length > 600 ? `${s.slice(0, 600)}...` : String(s); } catch { return String(v); } }
