// Runs every test file on all cores: longest files first, one queue, one compile.
import { fork } from 'node:child_process';
import { availableParallelism, tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SourceMap } from 'node:module';
import { bundle, findTests, loadConfig, loadEsbuild } from './bundle.mjs';

export const readSettings = root => { const f = join(root, 'ffci.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; };

// Times and statement lists of the last run. They change the order and the speed, never a result, so a file that is missing,
// broken or from another version is ignored.
function readPlan(file) {
  try {
    const { files, paths } = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof files === 'object' && files && Array.isArray(paths) && paths.every(p => Array.isArray(p) && p.every(s => typeof s === 'string'))) return { files, paths };
  } catch { /* ignored */ }
  return { files: {}, paths: [] };
}

export async function runTests({ root, workers = Math.max(1, availableParallelism() - 2), filter = [], cache = join(root, 'node_modules/.cache/ffci'), fileTimeout = 120_000 }) {
  const t0 = performance.now();
  // Start the processes first: they load their libraries while this one compiles.
  const pool = Array.from({ length: workers }, () => fork(new URL('./worker.mjs', import.meta.url), [], { execArgv: ['--no-warnings'], env: { PATH: process.env.PATH, TZ: 'UTC', NODE_ENV: 'test' }, serialization: 'advanced' }));
  const plan = readPlan(join(cache, 'plan.json'));
  // Between them, the processes prepare every migration state that several files start from, while this one compiles.
  const dir = mkdtempSync(join(tmpdir(), 'ffci-')), clean = () => { for (const w of pool) w.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); };
  process.once('exit', clean); // also after a crash or a cancelled job
  const jobs = pool.map(() => []), load = pool.map(() => 0);
  plan.paths.forEach((path, id) => { const i = load.indexOf(Math.min(...load)); jobs[i].push({ id, path }); load[i] += path.length; });
  const primed = Promise.all(pool.map((w, i) => new Promise(done => {
    w.once('message', m => done(m.primed)); w.once('exit', () => done([]));
    w.send({ warm: { root, dir, paths: jobs[i] } }, () => {});
  })));
  try { return await runOn(pool, { root, filter, cache, t0, plan, dir, primed, fileTimeout }); } finally { process.off('exit', clean); clean(); }
}

async function runOn(pool, { root, filter, cache, t0, plan, dir, primed, fileTimeout }) {
  const esbuild = loadEsbuild(root), config = await loadConfig(root, esbuild);
  const settings = readSettings(root);
  if (config.unsupported.length) throw new Error(`ffci cannot simulate these bindings: ${config.unsupported.join(', ')}`);
  const files = findTests(root, config.include).filter(f => !filter.length || filter.some(p => f.includes(p)));
  if (!files.length) throw new Error('no test files found');
  const { code } = await bundle(root, config, esbuild, files);
  const script = join(dir, 'bundle.js'), ready = (await primed).flat();
  writeFileSync(script, code);
  const built = performance.now();
  const queue = files.toSorted((a, b) => (plan.files[b]?.ms ?? 1e9) - (plan.files[a]?.ms ?? 1e9)), results = [], paths = new Map();
  await Promise.all(pool.map(w => new Promise(done => {
    let active = null, limit, why = 'the worker stopped during this file';
    w.on('message', m => {
      clearTimeout(limit);
      if (m.paths) { for (const { path, uses } of m.paths) { const k = JSON.stringify(path); paths.set(k, { path, uses: uses + (paths.get(k)?.uses ?? 0) }); } return done(); }
      if (m !== 'ready') results.push(m);
      active = queue.shift() ?? null;
      if (active) limit = setTimeout(() => { why = `no result after ${fileTimeout / 1000}s: an endless loop?`; w.kill('SIGKILL'); }, fileTimeout);
      w.send(active && { file: active }, () => {});
    });
    w.on('exit', () => { clearTimeout(limit); if (active) results.push({ file: active, tests: [], error: why, ms: 0, output: [] }); done(); });
    w.send({ root, config, script, dir, primed: ready }, () => {});
  })));
  const missing = files.filter(f => !results.some(r => r.file === f));
  for (const file of missing) results.push({ file, tests: [], error: 'this file did not run', ms: 0, output: [] });
  results.sort((a, b) => (a.file < b.file ? -1 : 1));
  if (!filter.length) try {
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'plan.json'), JSON.stringify({ files: Object.fromEntries(results.map(r => [r.file, { ms: Math.round(r.ms) }])), paths: [...paths.values()].filter(p => p.uses > 1).sort((a, b) => b.uses * b.path.length - a.uses * a.path.length).slice(0, 16).map(p => p.path) }));
  } catch { /* a scheduling hint only */ }
  const broken = results.some(r => r.error || r.tests.some(t => t.error));
  const source = broken && new SourceMap(JSON.parse((await bundle(root, config, esbuild, files, { sourcemap: true })).map));
  const place = text => text?.replace(/ffci\.js:(\d+):(\d+)/g, (all, line, column) => { const e = source.findEntry(line - 1, column - 1); return e.originalSource ? `${e.originalSource.replace(/^(\.\.\/)+/, '/').replace(`${root}/`, '')}:${e.originalLine + 1}:${e.originalColumn + 1}` : all; });
  if (broken) for (const r of results) { r.error = place(r.error); for (const t of r.tests) if (t.error) t.error = place(t.error); }
  // Tests that need the real runtime are named in ffci.json with a reason. They are reported as deferred, never as passed.
  const deferred = (settings.workerdOnly ?? []).filter(d => files.includes(d.file));
  for (const d of deferred) {
    const t = results.find(r => r.file === d.file)?.tests.find(t => t.name === d.test);
    if (!t) throw new Error(`ffci.json: no such test: ${d.file} > ${d.test}`);
    if (t.status === 'failed') { t.status = 'deferred'; t.reason = d.reason; } else d.stale = true;
  }
  const tests = results.flatMap(r => r.tests), count = s => tests.filter(t => t.status === s).length;
  // An empty file is a failure: a harness that collects nothing must never look green.
  const ok = results.every(r => !r.error && r.tests.length > 0) && !count('failed');
  return { ok, files: results, passed: count('passed'), failed: count('failed'), skipped: count('skipped'), deferred: count('deferred'), stale: deferred.filter(d => d.stale), buildMs: built - t0, totalMs: performance.now() - t0, bytes: code.length };
}
