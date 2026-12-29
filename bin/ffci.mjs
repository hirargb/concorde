#!/usr/bin/env node
import { resolve } from 'node:path';
import { runPipeline, stopOnSignals } from '../src/pipeline.mjs';

stopOnSignals();
const { ok, results, ms } = await runPipeline(resolve(process.argv[2] ?? '.'));
for (const r of results) if (!r.ok) console.log(`--- ${r.name}\n${r.output.trimEnd()}\n`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${(r.ms / 1000).toFixed(2).padStart(6)}s  ${r.name}${r.unchanged ? ' (unchanged)' : ''}${/files, .*deferred to workerd/.test(r.output) && r.ok ? `: ${r.output.trim().split('\n').at(-1)}` : ''}`);
console.log(`${ok ? 'PASS' : 'FAIL'} in ${(ms / 1000).toFixed(2)}s`);
process.exitCode = ok ? 0 : 1;
