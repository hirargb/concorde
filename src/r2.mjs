// R2 in a Map, with the same push/pop isolation as the D1 shim.
import { createHash } from 'node:crypto';

const bytesOf = async v => (v === null || v === undefined ? new Uint8Array() : new Uint8Array(await new Response(v).arrayBuffer()));
function view(key, o, body) {
  const meta = { key, version: o.etag, size: o.bytes.length, etag: o.etag, httpEtag: `"${o.etag}"`, uploaded: o.uploaded, httpMetadata: { ...o.http }, customMetadata: { ...o.custom }, checksums: {}, storageClass: 'Standard',
    writeHttpMetadata(h) { for (const [k, n] of [['contentType', 'content-type'], ['contentLanguage', 'content-language'], ['contentDisposition', 'content-disposition'], ['contentEncoding', 'content-encoding'], ['cacheControl', 'cache-control']]) if (o.http[k]) h.set(n, o.http[k]); } };
  if (!body) return meta;
  const res = new Response(body === true ? o.bytes : body);
  return Object.defineProperties(meta, { body: { get: () => res.body, enumerable: true }, bodyUsed: { get: () => res.bodyUsed, enumerable: true },
    arrayBuffer: { value: () => res.arrayBuffer() }, bytes: { value: () => res.bytes() }, text: { value: () => res.text() }, json: { value: () => res.json() }, blob: { value: () => res.blob() } });
}
export class R2 {
  #map = new Map(); #stack = [];
  push() { this.#stack.push(new Map(this.#map)); }
  pop() { this.#map = this.#stack.pop(); }
  close() { this.#map.clear(); }
  async put(key, value, options = {}) {
    const bytes = await bytesOf(value), h = options.httpMetadata;
    const http = h instanceof Headers ? { contentType: h.get('content-type') ?? undefined } : { ...h };
    const o = { bytes, http, custom: { ...options.customMetadata }, uploaded: new Date(), etag: createHash('md5').update(bytes).digest('hex') };
    this.#map.set(String(key), o);
    return view(String(key), o);
  }
  async head(key) { const o = this.#map.get(key); return o ? view(key, o) : null; }
  async get(key, options) {
    const o = this.#map.get(key);
    if (!o) return null;
    const r = options?.range;
    if (!r || r instanceof Headers) return view(key, o, true);
    const start = r.suffix !== undefined ? Math.max(0, o.bytes.length - r.suffix) : r.offset ?? 0;
    return view(key, o, o.bytes.slice(start, r.length !== undefined ? start + r.length : undefined));
  }
  async delete(keys) { for (const k of [keys].flat()) this.#map.delete(k); }
  async list({ prefix = '', delimiter, limit = 1000, cursor, startAfter } = {}) {
    const after = cursor ? Buffer.from(cursor, 'base64').toString() : startAfter ?? '';
    const objects = [], prefixes = new Set();
    let last = '', truncated = false;
    for (const key of [...this.#map.keys()].filter(k => k.startsWith(prefix) && k > after).sort()) {
      const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      const group = cut >= 0 ? key.slice(0, cut + delimiter.length) : null;
      if (group && (prefixes.has(group) || after.startsWith(group))) { last = key; continue; }
      if (objects.length + prefixes.size >= limit) { truncated = true; break; }
      if (group) prefixes.add(group); else objects.push(view(key, this.#map.get(key)));
      last = key;
    }
    return { objects, delimitedPrefixes: [...prefixes], truncated, ...(truncated ? { cursor: Buffer.from(last).toString('base64') } : {}) };
  }
}
