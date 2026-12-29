#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { runTests } from '../src/run.mjs';

for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, () => process.exit(130)); // runs the exit cleanup
const { values: v, positionals } = parseArgs({ allowPositionals: true, options: { root: { type: 'string', default: '.' }, workers: { type: 'string' }, json: { type: 'string' } } });
const r = await runTests({ root: resolve(v.root), filter: positionals, ...(v.workers ? { workers: Number(v.workers) } : {}) });
if (v.json) writeFileSync(v.json, JSON.stringify(r));
for (const f of r.files) {
  if (f.error) console.log(`FAIL ${f.file}\n${f.error}`);
  else if (!f.tests.length) console.log(`FAIL ${f.file}\nno tests in this file`);
  for (const t of f.tests) if (t.status === 'failed') console.log(`FAIL ${f.file} > ${t.name}\n${t.error}`);
  if (f.output.length) console.log(`  console:\n${f.output.slice(-20).map(l => `    ${l}`).join('\n')}`);
}
for (const f of r.files) for (const t of f.tests) if (t.status === 'deferred') console.log(`DEFERRED to workerd: ${f.file} > ${t.name}\n  ${t.reason}`);
for (const d of r.stale) console.log(`NOTE ffci.json: this test passes here now, remove it from workerdOnly: ${d.file} > ${d.test}`);
console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.files.length} files, ${r.passed} passed, ${r.failed} failed, ${r.skipped} skipped, ${r.deferred} deferred to workerd. build ${(r.buildMs / 1000).toFixed(2)}s, total ${(r.totalMs / 1000).toFixed(2)}s`);
process.exitCode = r.ok ? 0 : 1; // not process.exit: it drops output that is still in a pipe
