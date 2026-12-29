// Compiles every test file and the whole app once, into one script. Calling the script gives a fresh set of module
// instances, so each test file starts with clean module state without a second compile.
import { createRequire } from 'node:module';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const GLOB = /import\.meta\.glob\(\s*(\[[^\]]*\]|'[^']*'|"[^"]*")\s*,\s*(\{[^}]*\})\s*\)/g;
const posix = p => p.split('\\').join('/');

/** Vite's eager `?raw` import.meta.glob, the only form supported. Any other form stops the build. */
export function expandGlobs(source, file) {
  const imports = [];
  const code = source.replace(GLOB, (all, patterns, options) => {
    if (!/eager:\s*true/.test(options) || !/query:\s*['"]\?raw['"]/.test(options) || !/import:\s*['"]default['"]/.test(options)) throw new Error(`${file}: unsupported import.meta.glob options ${options}`);
    const dir = dirname(file), keys = new Set();
    for (const [, , p] of patterns.matchAll(/(['"])(.*?)\1/g)) for (const hit of globSync(p, { cwd: dir })) keys.add(posix(hit).startsWith('.') ? posix(hit) : `./${posix(hit)}`);
    return `({${[...keys].sort().map(k => { const n = `__glob${imports.length}`; imports.push(`import ${n} from ${JSON.stringify(`${k}?raw`)};`); return `${JSON.stringify(k)}: ${n}`; }).join(',')}})`;
  });
  if (/import\.meta\.glob/.test(code)) throw new Error(`${file}: unsupported import.meta.glob call`);
  return imports.length ? `${code}\n${imports.join('\n')}` : code;
}

export function parseJsonc(text) {
  const plain = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, s) => s ?? '');
  return JSON.parse(plain.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, s) => s ?? ''));
}

export function loadEsbuild(root) {
  const vite = join(root, 'node_modules/vite/package.json');
  return createRequire(existsSync(vite) ? vite : join(root, 'package.json'))('esbuild');
}

export async function loadConfig(root, esbuild) {
  const file = ['vitest.config.mts', 'vitest.config.ts'].map(f => join(root, f)).find(existsSync);
  if (!file) throw new Error(`no vitest config in ${root}`);
  const built = await esbuild.build({ entryPoints: [file], bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'silent',
    plugins: [{ name: 'config', setup(b) { b.onResolve({ filter: /^@cloudflare\/vitest-pool-workers\/config$|^vitest\/config$/ }, () => ({ path: 'config', namespace: 'stub' })); b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const defineWorkersConfig = c => c; export const defineConfig = c => c;' })); } }] });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', built.outputFiles[0].text)(module, module.exports, createRequire(file));
  const test = module.exports.default.test, workers = test.poolOptions?.workers ?? {};
  const wrangler = parseJsonc(readFileSync(resolve(root, workers.wrangler?.configPath ?? 'wrangler.jsonc'), 'utf8'));
  return { include: test.include, testTimeout: test.testTimeout ?? 5000, hookTimeout: test.hookTimeout ?? 10000, isolatedStorage: workers.isolatedStorage !== false, main: resolve(root, wrangler.main),
    vars: { ...wrangler.vars, ...workers.miniflare?.bindings }, d1: (wrangler.d1_databases ?? []).map(d => d.binding), r2: (wrangler.r2_buckets ?? []).map(d => d.binding),
    unsupported: ['durable_objects', 'kv_namespaces', 'queues', 'workflows', 'hyperdrive', 'services'].filter(k => wrangler[k] && JSON.stringify(wrangler[k]).length > 2) };
}

export async function bundle(root, config, esbuild, files, { sourcemap = false } = {}) {
  const entry = [`export const main = () => import(${JSON.stringify(config.main)});`, 'export const files = {', ...files.map(f => `${JSON.stringify(f)}: () => import(${JSON.stringify(join(root, f))}),`), '};'].join('\n');
  const built = await esbuild.build({
    stdin: { contents: entry, resolveDir: root, loader: 'js' }, bundle: true, write: false, format: 'cjs', platform: 'browser', target: 'esnext', outfile: 'ffci.js', sourcemap: sourcemap && 'external', sourcesContent: false,
    conditions: ['workerd', 'worker', 'browser'], mainFields: ['module', 'main'], external: ['vitest', 'cloudflare:*', 'node:*'], loader: { '.sql': 'text', '.txt': 'text', '.html': 'text' }, logLevel: 'silent', supported: { 'dynamic-import': false }, define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [{ name: 'vite-imports', setup(b) {
      // Raw text stays outside the script: the worker reads it on demand, so no process parses megabytes of strings.
      b.onResolve({ filter: /\?raw$/ }, a => { const path = resolve(a.resolveDir, a.path.slice(0, -4)); if (!existsSync(path)) return { errors: [{ text: `file not found: ${path}` }] }; return { path: `raw:${path}`, external: true }; });
      b.onLoad({ filter: /\.(spec|test)\.[mc]?tsx?$/ }, a => { const source = readFileSync(a.path, 'utf8'); return source.includes('import.meta.glob') ? { contents: expandGlobs(source, a.path), loader: 'ts' } : undefined; });
    } }],
  });
  const js = built.outputFiles.find(f => f.path.endsWith('.js')), map = built.outputFiles.find(f => f.path.endsWith('.map'));
  return { code: js.text, map: map?.text };
}

export const findTests = (root, include) => include.flatMap(p => globSync(p, { cwd: root })).map(posix).sort();
export const rel = (root, p) => posix(relative(root, p));
