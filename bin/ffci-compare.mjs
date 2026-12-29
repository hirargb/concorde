#!/usr/bin/env node
// Compares the fast lane with vitest's own JSON reports, test by test.
//   node bin/ffci-compare.mjs <fast.json> <vitest.json>...
import { readFileSync } from 'node:fs';
const [fast, ...slow] = process.argv.slice(2).map(f => JSON.parse(readFileSync(f, 'utf8')));
const tally = (map, key, status) => map.set(key, [...(map.get(key) ?? []), status].sort());
const a = new Map(), b = new Map();
for (const f of fast.files) for (const t of f.tests) tally(a, `${f.file} > ${t.name}`, t.status);
for (const r of slow) for (const f of r.testResults) for (const t of f.assertionResults) tally(b, `${f.name.slice(f.name.lastIndexOf('/test/') + 1)} > ${t.fullName}`, t.status === 'pending' ? 'skipped' : t.status);
let same = 0; const diff = [];
for (const key of new Set([...a.keys(), ...b.keys()])) { const x = String(a.get(key) ?? 'absent'), y = String(b.get(key) ?? 'absent'); if (x === y) same += a.get(key).length; else diff.push(`fast=${x} vitest=${y}  ${key}`); }
console.log(`${same} tests agree, ${diff.length} differ`);
for (const d of diff) console.log(d);
process.exitCode = diff.length ? 1 : 0;
