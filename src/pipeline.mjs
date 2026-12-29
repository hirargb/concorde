// Runs every step of ffci.json at the same time. "before" steps run first, and only when their key files changed.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSettings } from './run.mjs';

const TEST = new URL('../bin/ffci-test.mjs', import.meta.url).pathname;

// Each step leads its own process group, so a cancelled job also stops what the step started.
const running = new Set();
const stop = () => { for (const c of running) try { process.kill(-c.pid, 'SIGTERM'); } catch { /* already gone */ } };
export const stopOnSignals = () => { for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, () => { stop(); process.exit(130); }); };

function runStep(root, { name, run, tests }) {
  const start = performance.now();
  return new Promise(done => {
    const child = tests ? spawn(process.execPath, ['--no-warnings', TEST, '--root', root], { cwd: root, detached: true }) : spawn('/bin/sh', ['-c', run], { cwd: root, detached: true, env: { ...process.env, CI: '1', FFCI_CACHE: join(root, 'node_modules/.cache/ffci') } });
    running.add(child);
    let output = '';
    child.stdout.on('data', d => { output += d; }); child.stderr.on('data', d => { output += d; });
    child.on('error', e => done({ name, ok: false, ms: performance.now() - start, output: String(e) }));
    child.on('close', (code, signal) => { running.delete(child); done({ name, ok: code === 0, ms: performance.now() - start, output: signal ? `${output}\nstopped by ${signal}` : output }); });
  });
}

export function keyOf(root, step) {
  const h = createHash('sha256').update(step.run);
  for (const f of step.when) h.update(`\0${f}\0`).update(existsSync(join(root, f)) ? readFileSync(join(root, f)) : 'absent');
  return h.digest('hex');
}

export async function runPipeline(root) {
  const start = performance.now(), { steps = [], before = [] } = readSettings(root), results = [];
  if (!steps.length) throw new Error(`no steps in ${join(root, 'ffci.json')}`);
  const cache = join(root, 'node_modules/.cache/ffci');
  for (const step of before) {
    const stamp = join(cache, `${step.name}.stamp`), key = keyOf(root, step);
    if (existsSync(stamp) && readFileSync(stamp, 'utf8') === key) { results.push({ name: step.name, ok: true, ms: 0, output: '', unchanged: true }); continue; }
    const r = await runStep(root, step);
    results.push(r);
    if (!r.ok) return { ok: false, results, ms: performance.now() - start };
    mkdirSync(cache, { recursive: true }); writeFileSync(stamp, key);
  }
  mkdirSync(cache, { recursive: true });
  results.push(...await Promise.all(steps.map(s => runStep(root, s))));
  return { ok: results.every(r => r.ok), results, ms: performance.now() - start };
}
