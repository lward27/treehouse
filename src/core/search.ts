/**
 * Search for code by what it does. After a sync, each symbol gets keyword counts (sparse) and,
 * when a model is configured, a vector (dense). Both are searched by brute force over one ref.
 * Vectors are cached by the hash of their input, so unchanged code is never embedded twice,
 * and records name the file version they describe.
 */
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Item, Store } from './store.ts';
import type { SymbolItem } from './indexer.ts';
import { cosine, quantize, type Doc, type Embedder } from './embed.ts';
import { bm25, fuse, termCounts, type Terms } from './sparse.ts';
import { readOne } from './blobs.ts';
import { refKey, sourcePK, view } from './keys.ts';
import { find, symbols, type View } from './query.ts';

/** Enough for almost any symbol, and within every candidate model's context. */
const MAX_CHARS = 6000;
/** Keeps a record under DynamoDB's item size limit. */
const PER_RECORD = 150;
const SAVE_EVERY = 64;
/** Change when the tokenizer or the embedded text changes, so records are rebuilt. */
const VERSION = 1;

const recordPK = (v: string) => `${v}#E`;
const recordPath = (sk: string) => sk.slice(0, sk.lastIndexOf('#'));
const cachePK = (id: string, text: string) => `X#${id}#${createHash('sha256').update(text).digest('hex')}`;

/** Parsed source files. Config files and the directory map have no symbols to search. */
const sourceFiles = async (store: Store, v: string) =>
  (await store.query(v, { prefix: 'F#' })).filter((f) => f.lang && f.lang !== 'config');

function docFor(s: SymbolItem, lines: string[]): Doc {
  const body = lines.slice(s.line - 1, s.endLine).join('\n');
  return { title: `${s.path} ${s.qname}`, text: (s.doc ? `${s.doc}\n${body}` : body).slice(0, MAX_CHARS) };
}

async function vectorsFor(store: Store, embedder: Embedder, docs: Doc[]) {
  const keys = docs.map((d) => ({ PK: cachePK(embedder.id, `${d.title}\n${d.text}`), SK: 'V' }));
  const cached = new Map((await store.getMany(keys)).map((i) => [i.PK, i.data as Uint8Array]));
  const missing = keys.map((k, i) => (cached.has(k.PK) ? -1 : i)).filter((i) => i >= 0);
  // Saved in steps, so a file too large for one invocation still gets further on the next.
  for (let at = 0; at < missing.length; at += SAVE_EVERY) {
    const batch = missing.slice(at, at + SAVE_EVERY);
    const vectors = await embedder.documents(batch.map((i) => docs[i]!));
    const puts = batch.map((i, n) => ({ ...keys[i]!, data: new Uint8Array(quantize(vectors[n]!, embedder.dims).buffer) }));
    await store.write(puts);
    for (const p of puts) cached.set(p.PK, p.data);
  }
  return { vectors: keys.map((k) => cached.get(k.PK)!), computed: missing.length };
}

export interface IndexResult {
  files: number; symbols: number; computed: number; remaining: number;
  /** Set when the model could not be reached. Keyword search is still brought up to date. */
  error?: string;
}

/** Bring one ref's search records up to date, stopping after `budgetMs` so it fits in one invocation. */
export async function indexSearch(
  store: Store, embedder: Embedder | undefined, t: { repo: string; ref: string }, budgetMs = 120_000, clock = Date.now,
): Promise<IndexResult> {
  const started = clock();
  const v = view(t.repo, t.ref);
  if ((await store.get(refKey(t.repo, t.ref)))?.generation === undefined) throw new Error(`invalid ref: ${t.repo}@${t.ref} has no finished sync`);
  const files = await sourceFiles(store, v);
  const records = await store.query(recordPK(v));
  const current = new Map(records.map((r) => [r.SK, r]));
  const wanted = embedder?.id ?? '';
  const fresh = (f: Item) => {
    const r = current.get(`${f.SK.slice(2)}#0`);
    // Without a model, a record that has vectors is as good as one without.
    return !!r && r.hash === f.hash && r.version === VERSION && (!embedder || r.model === wanted);
  };

  const paths = new Set(files.map((f) => f.SK.slice(2)));
  const gone = records.filter((r) => !paths.has(recordPath(r.SK)));
  if (gone.length) await store.write([], gone.map(({ PK, SK }) => ({ PK, SK })));

  const pending = files.filter((f) => !fresh(f));
  const result: IndexResult = { files: 0, symbols: 0, computed: 0, remaining: pending.length };
  for (const file of pending) {
    if (result.files && clock() - started > budgetMs) break;
    const path = file.SK.slice(2);
    const syms = ((await store.query(v, { prefix: `S#${path}#` })) as unknown as SymbolItem[]).filter((s) => s.kind !== 'test');
    const source = syms.length ? await readOne(store, sourcePK(file.hash as string), 'SRC') : '';
    if (source === undefined) throw new Error(`source missing for ${path}`);
    const lines = source.split('\n');
    const docs = syms.map((s) => docFor(s, lines));
    let vectors: Uint8Array[] | undefined;
    if (embedder && !result.error) {
      try {
        const r = await vectorsFor(store, embedder, docs);
        vectors = r.vectors;
        result.computed += r.computed;
      } catch (err) {
        result.error = (err as Error).message;
      }
    }
    const puts: Item[] = [];
    for (let at = 0, n = 0; at === 0 || at < syms.length; at += PER_RECORD, n++) {
      const part = docs.slice(at, at + PER_RECORD);
      puts.push({
        PK: recordPK(v), SK: `${path}#${n}`, hash: file.hash, version: VERSION, model: vectors ? wanted : '',
        ids: syms.slice(at, at + PER_RECORD).map((s) => s.id),
        terms: gzipSync(JSON.stringify(part.map((d) => termCounts(d.title, d.text)))),
        data: vectors && Buffer.concat(vectors.slice(at, at + PER_RECORD)),
      });
    }
    // A shorter file needs fewer records; drop the ones left over.
    const written = new Set(puts.map((p) => p.SK));
    const extra = records.filter((r) => recordPath(r.SK) === path && !written.has(r.SK));
    await store.write(puts, extra.map(({ PK, SK }) => ({ PK, SK })));
    result.files++;
    result.symbols += syms.length;
    if (!embedder || vectors) result.remaining--;
  }
  return result;
}

export async function searchCode(
  store: Store, embedder: Embedder | undefined, v: View, query: string,
  o: { lang?: string; path?: string; limit?: number } = {},
): Promise<string[]> {
  const limit = o.limit ?? 10;
  const files = await sourceFiles(store, v.v);
  const hashes = new Map(files.map((f) => [f.SK.slice(2), f.hash]));
  let wanted: Int8Array | undefined;
  let note = '';
  try {
    if (embedder) wanted = quantize(await embedder.query(query), embedder.dims);
  } catch (err) {
    note = `[keyword results only: ${(err as Error).message.slice(0, 120)}]`;
  }

  const covered = new Set<string>();
  const withVectors = new Set<string>();
  const sparse: { id: string; terms: Terms }[] = [];
  const dense: { id: string; score: number }[] = [];
  for (const r of await store.query(recordPK(v.v))) {
    const path = recordPath(r.SK);
    if (r.hash !== hashes.get(path) || r.version !== VERSION) continue;
    covered.add(path);
    const vectors = wanted && r.model === embedder!.id ? (r.data as Uint8Array) : undefined;
    if (vectors) withVectors.add(path);
    if (o.path && !path.startsWith(o.path)) continue;
    const terms = JSON.parse(gunzipSync(r.terms as Uint8Array).toString('utf8')) as Terms[];
    (r.ids as string[]).forEach((id, i) => {
      sparse.push({ id, terms: terms[i]! });
      if (!vectors) return;
      const vector = new Int8Array(vectors.buffer, vectors.byteOffset + i * embedder!.dims, embedder!.dims);
      dense.push({ id, score: cosine(wanted!, vector) });
    });
  }
  dense.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));

  // Vectors lead: on described queries, equal weights rank worse than vectors alone.
  // Name matches get the same say, so an exact identifier in the query still wins.
  const ranked = fuse([
    { ids: dense.slice(0, 50).map((s) => s.id), weight: 3 },
    { ids: bm25(sparse, query).slice(0, 50).map((s) => s.id), weight: 1 },
    { ids: (await find(store, v, query, { path: o.path, limit: 20 })).map((s) => s.id), weight: 3 },
  ]);
  const found = (await symbols(store, v.v, ranked.slice(0, 200))).filter((s) => !o.lang || s.lang.startsWith(o.lang)).slice(0, limit);

  const lines = found.map((s) => `  ${s.id}  L${s.line}-${s.endLine}  ${s.signature}  [${s.kind}]${s.doc ? `  // ${s.doc}` : ''}`);
  if (!found.length) lines.push(`nothing found for "${query}"`);
  if (note) lines.unshift(note);
  const ready = wanted ? withVectors.size : covered.size;
  if (ready < files.length) lines.unshift(`[search index covers ${ready} of ${files.length} files; run \`treehouse sync\` to finish it]`);
  return lines;
}
