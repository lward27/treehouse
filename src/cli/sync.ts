import http from 'node:http';
import https from 'node:https';
import { gzipSync } from 'node:zlib';
import type { Endpoint } from './config.ts';
import { canAdvance, checkout, privateRef, scan } from './repo.ts';

const BATCH_BYTES = 1_500_000;
const BATCH_FILES = 100;

/** node:http rather than fetch: fetch gives up after 5 minutes without headers, and a first commit can take longer. */
export function call(endpoint: Endpoint, body: unknown): Promise<any> {
  const url = new URL(endpoint.ingest);
  const payload = gzipSync(JSON.stringify(body));
  const op = (body as { op: string }).op;
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json',
        'content-encoding': 'gzip', 'content-length': payload.length,
      },
      signal: AbortSignal.timeout(16 * 60_000),
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) return reject(new Error(`${op} failed (${res.statusCode}): ${text.slice(0, 500)}`));
        try { resolve(JSON.parse(text)); } catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Build search records for whatever the last commit changed. A server without this operation has no search. */
export async function indexSearch(endpoint: Endpoint, target: { repo: string; ref: string }, log: (line: string) => void = () => {}) {
  for (let before = Infinity; ;) {
    const r = await call(endpoint, { op: 'index-search', repo: target.repo, ref: target.ref }).catch((err: Error) => {
      if (/unknown op index-search/.test(err.message)) return { remaining: 0 };
      throw err;
    });
    if (r.error) throw new Error(r.error);
    if (!r.remaining) return;
    if (r.remaining >= before) throw new Error('indexing is not making progress');
    before = r.remaining;
    log(`search index: ${r.remaining} files to go`);
  }
}

export async function sync(endpoint: Endpoint, dir: string, log: (line: string) => void = () => {}, force = false) {
  const started = Date.now();
  const co = checkout(dir);
  if (!force && !co.ref.includes('~')) {
    const { commit: indexed } = await call(endpoint, { op: 'head', repo: co.repo, ref: co.ref });
    if (!canAdvance(co, indexed)) {
      log(`this checkout lacks the commit indexed for ${co.ref}; indexing it privately (--force replaces the shared index)`);
      co.ref = privateRef(co.ref);
    }
  }
  const { files, read } = scan(co.root);
  const missing = new Set<string>((await call(endpoint, { op: 'plan', files })).missing);
  const todo = files.filter((f) => missing.has(f.hash));
  log(`${co.repo}@${co.ref}: ${files.length} files, ${todo.length} to parse`);
  let batch: { path: string; content: string }[] = [];
  let bytes = 0;
  let done = 0;
  const flush = async () => {
    if (!batch.length) return;
    const r = await call(endpoint, { op: 'upload', files: batch });
    for (const f of r.failed) log(`could not parse ${f}`);
    done += batch.length;
    log(`parsed ${done}/${todo.length}`);
    batch = [];
    bytes = 0;
  };
  for (const f of todo) {
    const content = read(f.path);
    if (batch.length >= BATCH_FILES || bytes + content.length > BATCH_BYTES) await flush();
    batch.push({ path: f.path, content });
    bytes += content.length;
  }
  await flush();
  const result = await call(endpoint, { op: 'commit', repo: co.repo, ref: co.ref, commit: co.commit, files });
  return { ...co, parsed: todo.length, ...result, ms: Date.now() - started };
}
