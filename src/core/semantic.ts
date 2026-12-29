/**
 * Search by meaning. One vector per symbol, computed after a sync and searched by brute force.
 * Vectors are cached by the hash of their input, so unchanged code is never embedded twice,
 * and one record per file says which version of the file it describes.
 */
import { createHash } from 'node:crypto';
import type { Item, Store } from './store.ts';
import type { SymbolItem } from './indexer.ts';
import { cosine, quantize, type Doc, type Embedder } from './embed.ts';
import { readOne } from './blobs.ts';
import { refKey, sourcePK, view } from './keys.ts';
import { find, symbols, type View } from './query.ts';

/** Enough for almost any symbol, and within every candidate model's context. */
const MAX_CHARS = 6000;
/** Keeps a record under DynamoDB's item size limit. */
const PER_RECORD = 250;

const recordPK = (v: string) => `${v}#E`;
const cachePK = (id: string, text: string) => `X#${id}#${createHash('sha256').update(text).digest('hex')}`;

/** Parsed source files. Config files and the directory map have no symbols to embed. */
const sourceFiles = async (store: Store, v: string) =>
  (await store.query(v, { prefix: 'F#' })).filter((f) => f.lang && f.lang !== 'config');

function docFor(s: SymbolItem, lines: string[]): Doc {
  const body = lines.slice(s.line - 1, s.endLine).join('\n');
  return { title: `${s.path} ${s.qname}`, text: (s.doc ? `${s.doc}\n${body}` : body).slice(0, MAX_CHARS) };
}

export interface EmbedResult { files: number; symbols: number; computed: number; remaining: number }

/** Bring one ref's vectors up to date, stopping after `budgetMs` so it fits in one invocation. */
export async function embedPending(
  store: Store, embedder: Embedder, t: { repo: string; ref: string }, budgetMs = 120_000, clock = Date.now,
): Promise<EmbedResult> {
  const started = clock();
  const v = view(t.repo, t.ref);
  if ((await store.get(refKey(t.repo, t.ref)))?.generation === undefined) throw new Error(`invalid ref: ${t.repo}@${t.ref} has no finished sync`);
  const files = await sourceFiles(store, v);
  const records = await store.query(recordPK(v));
  const current = new Map(records.map((r) => [r.SK, r]));
  const fresh = (f: Item) => {
    const r = current.get(`${f.SK.slice(2)}#0`);
    return !!r && r.hash === f.hash && r.model === embedder.id;
  };

  const paths = new Set(files.map((f) => f.SK.slice(2)));
  const gone = records.filter((r) => !paths.has(r.SK.slice(0, r.SK.lastIndexOf('#'))));
  if (gone.length) await store.write([], gone.map(({ PK, SK }) => ({ PK, SK })));

  const pending = files.filter((f) => !fresh(f));
  const result: EmbedResult = { files: 0, symbols: 0, computed: 0, remaining: pending.length };
  for (const file of pending) {
    if (result.files && clock() - started > budgetMs) break;
    const path = file.SK.slice(2);
    const syms = ((await store.query(v, { prefix: `S#${path}#` })) as unknown as SymbolItem[]).filter((s) => s.kind !== 'test');
    const source = syms.length ? await readOne(store, sourcePK(file.hash as string), 'SRC') : '';
    if (source === undefined) throw new Error(`source missing for ${path}`);
    const lines = source.split('\n');
    const docs = syms.map((s) => docFor(s, lines));
    const keys = docs.map((d) => ({ PK: cachePK(embedder.id, `${d.title}\n${d.text}`), SK: 'V' }));
    const cached = new Map((await store.getMany(keys)).map((i) => [i.PK, i.data as Uint8Array]));
    const missing = keys.map((k, i) => (cached.has(k.PK) ? -1 : i)).filter((i) => i >= 0);
    if (missing.length) {
      const vectors = await embedder.documents(missing.map((i) => docs[i]!));
      const puts = missing.map((i, n) => ({ ...keys[i]!, data: new Uint8Array(quantize(vectors[n]!, embedder.dims).buffer) }));
      await store.write(puts);
      for (const p of puts) cached.set(p.PK, p.data);
    }
    const puts: Item[] = [];
    for (let at = 0, n = 0; at === 0 || at < syms.length; at += PER_RECORD, n++) {
      puts.push({
        PK: recordPK(v), SK: `${path}#${n}`, hash: file.hash, model: embedder.id,
        ids: syms.slice(at, at + PER_RECORD).map((s) => s.id),
        data: Buffer.concat(keys.slice(at, at + PER_RECORD).map((k) => cached.get(k.PK)!)),
      });
    }
    // A shorter file needs fewer records; drop the ones left over.
    const written = new Set(puts.map((p) => p.SK));
    const extra = records.filter((r) => r.SK.slice(0, r.SK.lastIndexOf('#')) === path && !written.has(r.SK));
    await store.write(puts, extra.map(({ PK, SK }) => ({ PK, SK })));
    result.files++;
    result.symbols += syms.length;
    result.computed += missing.length;
    result.remaining--;
  }
  return result;
}

export async function searchCode(
  store: Store, embedder: Embedder, v: View, query: string, o: { lang?: string; path?: string; limit?: number } = {},
): Promise<string[]> {
  const limit = o.limit ?? 10;
  const files = await sourceFiles(store, v.v);
  const hashes = new Map(files.map((f) => [f.SK.slice(2), f.hash]));
  const records = (await store.query(recordPK(v.v))).filter((r) => r.model === embedder.id);
  const covered = new Set<string>();
  const wanted = quantize(await embedder.query(query), embedder.dims);
  const scored: { id: string; score: number }[] = [];
  for (const r of records) {
    const path = r.SK.slice(0, r.SK.lastIndexOf('#'));
    if (r.hash !== hashes.get(path)) continue;
    covered.add(path);
    if (o.path && !path.startsWith(o.path)) continue;
    const data = r.data as Uint8Array;
    (r.ids as string[]).forEach((id, i) => {
      const vector = new Int8Array(data.buffer, data.byteOffset + i * embedder.dims, embedder.dims);
      scored.push({ id, score: cosine(wanted, vector) });
    });
  }
  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));

  // Reciprocal rank fusion with name matches, so an exact identifier in the query still wins.
  const fused = new Map<string, number>();
  const add = (ids: string[]) => ids.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + 1 / (60 + rank)));
  add(scored.slice(0, 50).map((s) => s.id));
  add((await find(store, v, query, { path: o.path, limit: 20 })).map((s) => s.id));
  const ranked = [...fused].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([id]) => id);
  const found = (await symbols(store, v.v, ranked)).filter((s) => !o.lang || s.lang.startsWith(o.lang)).slice(0, limit);

  const lines = found.map((s) => `  ${s.id}  L${s.line}-${s.endLine}  ${s.signature}  [${s.kind}]${s.doc ? `  // ${s.doc}` : ''}`);
  if (covered.size < files.length) lines.unshift(`[search index covers ${covered.size} of ${files.length} files; run \`treehouse sync\` to finish it]`);
  if (!found.length) lines.push(`nothing found for "${query}"`);
  return lines;
}
