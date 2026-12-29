// End to end on small projects made in a temporary folder. FFCI_LIBS names a folder whose node_modules has vitest, esbuild and
// @cloudflare/vitest-pool-workers; without it these tests are skipped and say so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expandGlobs, parseJsonc } from '../src/bundle.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { runTests } from '../src/run.mjs';

const libs = process.env.FFCI_LIBS, needs = { skip: libs ? false : 'set FFCI_LIBS to run', concurrency: false };
const HEAD = "import { env, createExecutionContext, waitOnExecutionContext, SELF } from 'cloudflare:test';\nimport { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';\nimport { count } from '../src/index';\n";
async function project(files, check, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ffci-t-'));
  try {
    mkdirSync(join(root, 'src')); mkdirSync(join(root, 'test')); mkdirSync(join(root, 'node_modules'));
    for (const p of ['vitest', 'vite', 'esbuild', '@vitest', 'chai']) symlinkSync(join(libs, 'node_modules', p), join(root, 'node_modules', p));
    const all = { 'package.json': '{"type":"module"}', 'wrangler.jsonc': '{ // comment\n "main": "src/index.ts", "vars": { "URL": "https://a.test//x" }, "d1_databases": [{ "binding": "DB" }], }',
      'vitest.config.mts': "import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config'; export default defineWorkersConfig({ test: { testTimeout: 300, include: ['test/**/*.spec.ts'], poolOptions: { workers: { wrangler: { configPath: './wrangler.jsonc' } } } } });",
      'src/index.ts': "let n = 0; export const count = () => ++n; export default { async fetch(r: Request, env: any) { return new Response(env.URL); } };", ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`test/${k}.spec.ts`, HEAD + v])), ...extra };
    for (const [f, text] of Object.entries(all)) writeFileSync(join(root, f), text);
    await check(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const run = (root, workers = 2) => runTests({ root, workers });
const status = r => Object.fromEntries(r.files.flatMap(f => f.tests.map(t => [t.name, t.status])));

test('import.meta.glob: raw imports are expanded, other forms stop the build', () => {
  const out = expandGlobs("const m = import.meta.glob('./*.mjs', { query: '?raw', import: 'default', eager: true });", import.meta.filename);
  assert.match(out, /import __glob\d+ from "\.\/run\.test\.mjs\?raw"/);
  assert.throws(() => expandGlobs("import.meta.glob('./*.ts')", 'a.ts'), /unsupported/);
});
test('JSONC keeps slashes and commas inside strings', () => assert.deepEqual(parseJsonc('{"a":"//x,]", /* c */ "b":[1,],}'), { a: '//x,]', b: [1] }));

test('passes, hooks, isolation, fresh module state and virtual time', needs, () => project({
  a: `describe('s', () => { beforeAll(async () => { await env.DB.prepare('CREATE TABLE t (x)').run(); });
      it('writes', async () => { await env.DB.prepare('INSERT INTO t VALUES (?)').bind(1).run(); expect(count()).toBe(1); });
      it('is undone', async () => { expect((await env.DB.prepare('SELECT * FROM t').all()).results).toHaveLength(0); }); });
    it('serves', async () => { expect(await (await SELF.fetch('https://x.test/')).text()).toBe('https://a.test//x'); });`,
  c: `it('two writes never share a millisecond', async () => { await env.DB.prepare('CREATE TABLE w (at)').run(); const at: number[] = [];
      for (let i = 0; i < 50; i++) { at.push(Date.now()); await env.DB.prepare('INSERT INTO w VALUES (?)').bind(at[i]).run(); } expect(new Set(at).size).toBe(50); expect(at).toEqual(at.toSorted((a, b) => a - b)); });`,
  b: `it('has its own modules', () => { expect(count()).toBe(1); });
    it('sleeps without waiting, in order', async () => { const s = Date.now(), seen: number[] = []; setTimeout(() => seen.push(2), 200); await new Promise(r => setTimeout(r, 100)); seen.push(1); await new Promise(r => setTimeout(r, 60_000)); expect(seen).toEqual([1, 2]); expect(Date.now() - s).toBeGreaterThanOrEqual(60_000); });
    it('work wins a race against a timer', async () => { const digest = async () => { let b: ArrayBuffer = new Uint8Array(4e6).buffer as ArrayBuffer; for (let i = 0; i < 5; i++) b = await crypto.subtle.digest('SHA-512', new Uint8Array(4e6)); return 'work'; }; expect(await Promise.race([digest(), new Promise(r => setTimeout(() => r('timer'), 5000))])).toBe('work'); });
    it('waits for waitUntil', async () => { const c = createExecutionContext(); let done = false; c.waitUntil(new Promise(r => setTimeout(r, 3500)).then(() => { done = true; })); await waitOnExecutionContext(c); expect(done).toBe(true); });
    it('fakes the date', () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(5); expect(new Date().getTime()).toBe(5); expect(new Date() instanceof Date).toBe(true); vi.useRealTimers(); expect(Date.now()).toBeGreaterThan(5); });
    it.each([[1, 2], [2, 3]])('adds %i', (a, b) => { expect(a + 1).toBe(b); });`,
}, async root => { const r = await run(root); assert.equal(r.ok, true, JSON.stringify(r.files, null, 1)); assert.equal(r.passed, 11); }));

// Negative controls: each of these must turn the run red.
test('faults turn the run red', needs, () => project({
  wrong: `it('wrong value', () => { expect(1).toBe(2); }); it('still runs', () => {});`,
  hang: `it('hangs', () => new Promise(() => {}));`,
  net: `it('uses the network', async () => { await fetch('https://example.com'); });`,
  hook: `describe('h', () => { beforeAll(() => { throw new Error('no setup'); }); it('never ran', () => {}); });`,
  waits: `it('background error', async () => { const c = createExecutionContext(); c.waitUntil(Promise.reject(new Error('late'))); await waitOnExecutionContext(c); });`,
  api: `it('unknown api', () => { (vi as any).advanceTimersByTime(1); });`,
}, async root => {
  const r = await run(root), s = status(r);
  assert.equal(r.ok, false);
  assert.deepEqual(s, { 'wrong value': 'failed', 'still runs': 'passed', hangs: 'failed', 'uses the network': 'failed', 'h never ran': 'failed', 'background error': 'failed', 'unknown api': 'failed' });
  assert.match(r.files.find(f => f.file.includes('wrong')).tests[0].error, /test\/wrong\.spec\.ts:4:/);
}));
for (const [what, text, error] of [
  ['a file with no tests', '', undefined], ['a file that throws on load', "throw new Error('load');", /load/], ['a worker that dies', "it('dies', () => { (globalThis as any).process.exit(0); });", /worker stopped/],
  ['a rejection that nobody handles', "it('looks fine', () => { void Promise.reject(new Error('loose')); });", /unhandled: Error: loose/],
]) test(`${what} turns the run red`, needs, () => project({ bad: text, good: "it('ok', () => {});" }, async root => { const r = await run(root); assert.equal(r.ok, false); if (error) assert.match(r.files[0].error, error); assert.equal(r.files[1].tests[0].status, 'passed'); }));

test('a deferred test is reported as deferred, and an unknown name is an error', needs, () => project({ a: "it('tz', () => { expect(1).toBe(2); });" }, async root => {
  const set = name => writeFileSync(join(root, 'ffci.json'), JSON.stringify({ workerdOnly: [{ file: 'test/a.spec.ts', test: name, reason: 'r' }] }));
  set('tz'); const r = await run(root); assert.equal(r.ok, true); assert.equal(r.passed, 0); assert.equal(r.deferred, 1);
  set('gone'); await assert.rejects(run(root), /no such test/);
}));
test('a broken, old or wrong cache file never changes a result', needs, () => project({ a: "it('ok', async () => { await env.DB.prepare('CREATE TABLE t (x)').run(); expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM t').first('n')).toBe(0); });" }, async root => {
  const cache = join(root, 'cache'); mkdirSync(cache);
  for (const text of ['', '{', 'null', '{"files":{},"paths":[{"id":"x"}]}', '{"files":{"test/a.spec.ts":null},"paths":[["NOT SQL","CREATE TABLE t (x, y)"]]}']) {
    writeFileSync(join(cache, 'plan.json'), text);
    const r = await runTests({ root, workers: 2, cache }); assert.equal(r.ok, true, text); assert.equal(r.passed, 1);
  }
}));
test('unsupported bindings stop the run', needs, () => project({ a: "it('x', () => {});" }, async root => { await assert.rejects(run(root), /cannot simulate.*kv_namespaces/); }, { 'wrangler.jsonc': '{"main":"src/index.ts","kv_namespaces":[{"binding":"K"}]}' }));

test('pipeline: steps run together, one failure fails all, install runs only when its files change', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ffci-p-'));
  try {
    const write = steps => writeFileSync(join(root, 'ffci.json'), JSON.stringify({ before: [{ name: 'install', when: ['lock'], run: 'echo x >> installs' }], steps }));
    writeFileSync(join(root, 'lock'), '1'); write([{ name: 'a', run: 'sleep 0.4' }, { name: 'b', run: 'sleep 0.4' }, { name: 'c', run: 'sleep 0.4' }]);
    const one = await runPipeline(root); assert.equal(one.ok, true); assert.ok(one.ms < 1100, `${one.ms}`);
    assert.equal((await runPipeline(root)).results[0].unchanged, true);
    writeFileSync(join(root, 'lock'), '2'); assert.equal((await runPipeline(root)).results[0].unchanged, undefined);
    write([{ name: 'a', run: 'true' }, { name: 'b', run: 'echo why; exit 3' }]);
    const bad = await runPipeline(root); assert.equal(bad.ok, false); assert.match(bad.results.find(r => r.name === 'b').output, /why/);
    writeFileSync(join(root, 'ffci.json'), '{}'); await assert.rejects(runPipeline(root), /no steps/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('long failure output reaches the reader completely', needs, () => project({ a: Array.from({ length: 300 }, (_, i) => `it('n${i}', () => { expect('${'x'.repeat(300)}').toBe('y'); });`).join('\n') }, async root => {
  const out = spawnSync(process.execPath, ['--no-warnings', new URL('../bin/ffci-test.mjs', import.meta.url).pathname, '--root', root], { encoding: 'utf8', maxBuffer: 1e8 });
  assert.equal(out.status, 1); assert.match(out.stdout.trim().split('\n').at(-1), /^FAIL 1 files, 0 passed, 300 failed/);
}));
test('the command exits 1 when a step fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'ffci-c-'));
  try { writeFileSync(join(root, 'ffci.json'), '{"steps":[{"name":"x","run":"false"}]}'); assert.equal(spawnSync(process.execPath, [new URL('../bin/ffci.mjs', import.meta.url).pathname, root]).status, 1); }
  finally { rmSync(root, { recursive: true, force: true }); }
});
test('a cancelled job leaves no process and no temporary folder', needs, () => project({ a: "it('spins', () => { for (;;); });" }, async root => {
  const tmp = join(root, 'tmp'); mkdirSync(tmp);
  writeFileSync(join(root, 'ffci.json'), JSON.stringify({ steps: [{ name: 'tests', tests: true }, { name: 'slow', run: `sleep 300 # ${root}` }] }));
  const table = () => spawnSync('ps', ['-Ao', 'pid=,ppid=,stat='], { encoding: 'utf8' }).stdout.trim().split('\n').map(l => l.trim().split(/\s+/)).filter(p => !p[2].startsWith('Z'));
  const below = pid => table().filter(p => p[1] === String(pid)).flatMap(p => [p[0], ...below(p[0])]);
  const until = async ok => { for (let i = 0; i < 100 && !ok(); i++) await new Promise(r => setTimeout(r, 50)); return ok(); };
  const job = spawn(process.execPath, ['--no-warnings', new URL('../bin/ffci.mjs', import.meta.url).pathname, root], { env: { ...process.env, TMPDIR: tmp } });
  let started = [];
  try {
    assert.ok(await until(() => readdirSync(tmp).some(f => existsSync(join(tmp, f, 'bundle.js')))));
    await new Promise(r => setTimeout(r, 500)); // the endless loop is running now
    started = below(job.pid); assert.ok(started.length >= 3, String(started));
    job.kill('SIGTERM');
    const left = () => table().map(p => p[0]).filter(p => started.includes(p));
    assert.ok(await until(() => !left().length && !readdirSync(tmp).length), `left: ${left()} ${readdirSync(tmp)}`);
  } finally { for (const p of [job.pid, ...started]) try { process.kill(Number(p), 'SIGKILL'); } catch { /* gone, as it should be */ } }
}));
test('an endless loop fails its file and the other files still run', needs, () => project({ a: "it('spins', () => { for (;;); });", b: "it('ok', () => {});" }, async root => {
  const r = await runTests({ root, workers: 2, fileTimeout: 1500 });
  assert.equal(r.ok, false); assert.match(r.files[0].error, /endless loop/); assert.equal(r.files[1].tests[0].status, 'passed');
}));
