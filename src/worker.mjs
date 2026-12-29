// One process: takes test files from the parent until none are left. Processes, not threads: SQLite's allocator lock is
// shared by all threads of a process and made 8 threads slower than one.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import vm from 'node:vm';
import { D1, adopt, onWrite, prime, usedPaths } from './d1.mjs';
import { R2 } from './r2.mjs';
import { createClock, realTimers } from './clock.mjs';
import { createVitest, describeError } from './vitest-shim.mjs';

const clock = createClock();
let root, config, vitest, factory, pristine;

const raw = new Map();
const readRaw = path => { let text = raw.get(path); if (text === undefined) raw.set(path, text = readFileSync(path, 'utf8')); return text; };

class WorkersRequest extends Request {
  constructor(input, init) {
    super(input, init?.body instanceof ReadableStream && !init.duplex ? { ...init, duplex: 'half' } : init);
    const cf = init?.cf ?? input?.cf;
    if (cf) Object.defineProperty(this, 'cf', { value: cf, enumerable: true, configurable: true });
  }
  clone() { const c = super.clone(); if (this.cf) Object.defineProperty(c, 'cf', { value: this.cf, enumerable: true, configurable: true }); return c; }
}
Object.defineProperty(WorkersRequest, 'name', { value: 'Request' });

// The libraries load while the parent is still compiling, so a worker is warm when the script arrives.
let library;
async function warm({ root, dir, paths }) {
  library = createVitest(root, {}, clock);
  await library;
  const done = paths.map(({ id, path }) => {
    const { steps, images } = prime(path);
    for (const [depth, image] of images) writeFileSync(join(dir, `${id}-${depth}`), image);
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(steps));
    return { id, depths: [...images.keys()] };
  });
  process.send({ primed: done });
}
async function start(message) {
  ({ root, config } = message);
  vitest = await (library ?? createVitest(root, {}, clock));
  vitest.configure({ testTimeout: config.testTimeout, hookTimeout: config.hookTimeout });
  for (const { id, depths } of message.primed) adopt(JSON.parse(readFileSync(join(message.dir, `${id}.json`), 'utf8')), depths, depth => readFileSync(join(message.dir, `${id}-${depth}`)));
  factory = new vm.Script(`(function (require, module, exports) {${readFileSync(message.script, 'utf8')}\n})`, { filename: 'ffci.js' }).runInThisContext();
  globalThis.Request = WorkersRequest;
  globalThis.fetch = async input => { throw new TypeError(`network is blocked in tests: ${new URL(input?.url ?? input).origin}`); };
  clock.install();
  onWrite(clock.afterWrite);
  pristine = Object.getOwnPropertyDescriptors(globalThis);
}
function restoreGlobals() {
  for (const k of Reflect.ownKeys(globalThis)) if (!(k in pristine) && Object.getOwnPropertyDescriptor(globalThis, k).configurable) delete globalThis[k];
  for (const k of ['fetch', 'Date', 'crypto', 'caches', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Request', 'Response']) if (pristine[k]) Object.defineProperty(globalThis, k, pristine[k]);
}

function executionContext() {
  const pending = [];
  return { waitUntil(p) { p = Promise.resolve(p); p.catch(() => {}); pending.push(p); }, passThroughOnException() {}, props: {}, exports: {}, pending };
}
async function settle(ctx) {
  const errors = [];
  while (ctx.pending.length) for (const r of await Promise.allSettled(ctx.pending.splice(0))) if (r.status === 'rejected') errors.push(r.reason);
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors);
}

const loose = [];
process.on('unhandledRejection', e => loose.push(e));
process.on('uncaughtException', e => loose.push(e));

async function runFile(file) {
  const start = realTimers.now(), env = { ...config.vars }, stores = [], output = [];
  for (const b of config.d1) stores.push(env[b] = new D1());
  for (const b of config.r2) stores.push(env[b] = new R2());
  const storage = config.isolatedStorage ? { push: forTest => stores.forEach(s => s.push(forTest)), pop: () => stores.forEach(s => s.pop()) } : { push() {}, pop() {} };
  const saved = {};
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) { saved[m] = console[m]; console[m] = (...a) => { if (output.length < 2000) output.push(a.map(x => (typeof x === 'string' ? x : x instanceof Error ? x.stack : JSON.stringify(x))).join(' ').slice(0, 500)); }; }
  const module = { exports: {} };
  const test = { env, createExecutionContext: executionContext, waitOnExecutionContext: settle,
    SELF: { async fetch(input, init) { const ctx = executionContext(); const worker = (await module.exports.main()).default; const res = await worker.fetch(new Request(input, init), env, ctx); await settle(ctx); return res; } } };
  let tests = [], error;
  try {
    factory(id => (id === 'vitest' ? vitest.api : id === 'cloudflare:test' ? test : id.startsWith('raw:') ? readRaw(id.slice(4)) : nodeRequire(id)), module, module.exports);
    tests = await vitest.run(() => module.exports.files[file](), storage);
  } catch (e) { error = describeError(e); }
  await new Promise(realTimers.setImmediate);
  vitest.reset();
  Object.assign(console, saved);
  restoreGlobals();
  for (const e of loose.splice(0)) error = `${error ? `${error}\n` : ''}unhandled: ${describeError(e)}`;
  for (const s of stores) s.close();
  const result = { file, tests, error, ms: realTimers.now() - start, skippedMs: clock.skipped(), output: error || tests.some(t => t.status === 'failed') ? output : [] };
  clock.reset();
  return result;
}

// A fault in the harness itself must fail the file. Without this, unhandledRejection above would hide it and the run would hang.
process.on('message', async message => {
  if (message === null) return process.send({ paths: usedPaths() }, () => process.exit(0));
  if (message.warm) return void warm(message.warm).catch(() => process.send({ primed: [] }));
  if (message.script) return start(message).then(() => process.send('ready'), e => { process.stderr.write(`${describeError(e)}\n`); process.exit(1); });
  process.send(await runFile(message.file).catch(e => ({ file: message.file, tests: [], error: `harness fault: ${describeError(e)}`, ms: 0, output: [] })));
});
