/** Ingestion: plan -> upload (parse) -> commit (link and write what changed). */
import { createHash, randomUUID } from 'node:crypto';
import type { Store, Item, Key } from './store.ts';
import type { Edge, Facts, Lang, Sym } from './types.ts';
import type { Extractor } from './extract/parser.ts';
import { chunk, readChunked } from './blobs.ts';
import { dirOf, isTestPath, langOf } from './lang.ts';
import { link, symId } from './link/link.ts';
import { factsPK, inPK, namePK, outPK, refKey, repoKey, sourcePK, view, wordPK, words } from './keys.ts';

export interface ManifestEntry { path: string; hash: string }
export const MAX_FILE_BYTES = 1_000_000;
const LOCK_MS = 15 * 60_000;

export const sha256 = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');

export function validateName(kind: 'repo' | 'ref', name: unknown): string {
  if (typeof name !== 'string' || !name || name.length > 200 || /[#\0\n]/.test(name)) throw new Error(`invalid ${kind} name`);
  return name;
}

function validateEntry(e: ManifestEntry) {
  if (typeof e?.path !== 'string' || e.path.length > 600 || /[\0\n#]/.test(e.path) || !/^[0-9a-f]{64}$/.test(e.hash)) {
    throw new Error(`invalid manifest entry: ${String(e?.path).slice(0, 80)}`);
  }
}

/** Hashes the server has not parsed yet. */
export async function plan(store: Store, files: ManifestEntry[]): Promise<string[]> {
  const wanted = new Map<string, string>();
  for (const f of files) {
    validateEntry(f);
    const lang = langOf(f.path);
    if (lang) wanted.set(factsPK(lang, f.hash), f.hash);
  }
  const have = new Set((await store.getMany([...wanted.keys()].map((PK) => ({ PK, SK: 'FACTS#0' })))).map((i) => i.PK));
  return [...new Set([...wanted].filter(([pk]) => !have.has(pk)).map(([, hash]) => hash))];
}

export async function upload(store: Store, extractor: Extractor, files: { path: string; content: string }[]) {
  let parsed = 0;
  const failed: string[] = [];
  const sources: Item[] = [];
  const parsedFacts: Item[] = [];
  for (const { path, content } of files) {
    const lang = langOf(path);
    if (!lang || Buffer.byteLength(content) > MAX_FILE_BYTES) continue;
    const hash = sha256(content);
    let facts: Facts;
    try {
      facts = await extractor.extract(lang, content);
    } catch (err) {
      // One unparseable file must not stop a sync; it is indexed as empty and reported.
      failed.push(`${path}: ${(err as Error).message}`);
      facts = { lang, symbols: [], imports: [], refs: [], parseErrors: true };
    }
    sources.push(...chunk(sourcePK(hash), 'SRC', content));
    parsedFacts.push(...chunk(factsPK(lang, hash), 'FACTS', JSON.stringify(facts)));
    parsed++;
  }
  // Source first: facts presence is what marks a file as ingested.
  await store.write(sources);
  await store.write(parsedFacts);
  return { parsed, failed };
}

export interface CommitResult { generation: number; files: number; changedFiles: number; written: number; deleted: number }

export async function commit(
  store: Store, input: { repo: string; ref: string; commit?: string; files: ManifestEntry[]; now?: number },
): Promise<CommitResult> {
  const repo = validateName('repo', input.repo);
  const ref = validateName('ref', input.ref);
  const now = input.now ?? Date.now();
  const lock = await acquire(store, repo, ref, now);
  try {
    const result = await relink(store, repo, ref, input.files);
    const generation = ((lock.generation as number | undefined) ?? 0) + (result.changedFiles ? 1 : 0);
    await store.putIf({
      ...refKey(repo, ref), version: (lock.version as number) + 1, generation,
      commit: input.commit, updatedAt: now, fileCount: result.files,
    }, lock.version as number);
    await store.write([{ ...repoKey(repo), updatedAt: now }]);
    return { generation, ...result };
  } catch (err) {
    const { lockOwner: _o, lockUntil: _u, ...free } = lock;
    await store.putIf({ ...free, ...refKey(repo, ref), version: (lock.version as number) + 1 }, lock.version as number);
    throw err;
  }
}

async function acquire(store: Store, repo: string, ref: string, now: number): Promise<Item> {
  const current = await store.get(refKey(repo, ref));
  if (current && ((current.lockUntil as number | undefined) ?? 0) > now) throw new Error(`another sync of ${repo}@${ref} is running`);
  const next: Item = {
    ...current, ...refKey(repo, ref), version: ((current?.version as number | undefined) ?? 0) + 1,
    lockOwner: randomUUID(), lockUntil: now + LOCK_MS,
  };
  if (!(await store.putIf(next, current?.version as number | undefined))) throw new Error(`another sync of ${repo}@${ref} is running`);
  return next;
}

async function loadFacts(store: Store, files: ManifestEntry[]): Promise<Map<string, Facts>> {
  const known = files.filter((f) => langOf(f.path));
  const texts = await readChunked(store, known.map((f) => ({ PK: factsPK(langOf(f.path)!, f.hash), prefix: 'FACTS' })));
  const out = new Map<string, Facts>();
  known.forEach((f, i) => {
    if (texts[i] === undefined) throw new Error(`not uploaded: ${f.path}`);
    out.set(f.path, JSON.parse(texts[i]!));
  });
  return out;
}

async function relink(store: Store, repo: string, ref: string, manifest: ManifestEntry[]) {
  manifest.forEach(validateEntry);
  const facts = await loadFacts(store, manifest);
  const edges = link(facts);
  const v = view(repo, ref);
  const items = buildItems(v, facts, edges);
  const hashes = new Map(manifest.map((f) => [f.path, f.hash]));

  const old = new Map((await store.query(v, { prefix: 'F#' })).map((i) => [i.SK.slice(2), i]));
  const changed = [...new Set([...items.keys(), ...old.keys()])].map((path) => {
    const next = (items.get(path) ?? []).sort((a, b) => (a.PK + a.SK < b.PK + b.SK ? -1 : 1));
    const digests = next.map((i) => [i.PK, i.SK, sha256(JSON.stringify(i)).slice(0, 16)] as Entry);
    return { path, next, digests, digest: sha256(JSON.stringify([hashes.get(path) ?? '', digests])), present: items.has(path) };
  }).filter((c) => !(c.present && old.get(c.path)?.digest === c.digest));

  const listed = await readChunked(store, changed.map((c) => ({ PK: v, prefix: `W#${c.path}` })));
  const unions: Item[] = [];
  const puts: Item[] = [];
  const dels: Key[] = [];
  const finals: Item[] = [];
  const records: Item[] = [];
  const removed: Key[] = [];
  for (const [n, c] of changed.entries()) {
    const previous = new Map<string, Entry>((listed[n] ? (JSON.parse(listed[n]!) as Entry[]) : []).map((e) => [`${e[0]}\0${e[1]}`, e]));
    const current = new Set(c.digests.map(([pk, sk]) => `${pk}\0${sk}`));
    puts.push(...c.next.filter((_, i) => previous.get(`${c.digests[i]![0]}\0${c.digests[i]![1]}`)?.[2] !== c.digests[i]![2]));
    dels.push(...[...previous].filter(([k]) => !current.has(k)).map(([, e]) => ({ PK: e[0], SK: e[1] })));
    const added = c.digests.filter(([pk, sk]) => !previous.has(`${pk}\0${sk}`)).map(([pk, sk]) => [pk, sk, '']);
    unions.push(...chunk(v, `W#${c.path}`, JSON.stringify([...previous.values(), ...added])));
    if (c.present) {
      const f = facts.get(c.path);
      finals.push(...chunk(v, `W#${c.path}`, JSON.stringify(c.digests)));
      records.push({ PK: v, SK: `F#${c.path}`, digest: c.digest, hash: hashes.get(c.path), lang: f?.lang, symbols: f?.symbols.length, parseErrors: f?.parseErrors });
    } else {
      const stale = await store.query(v, { prefix: `W#${c.path}#` });
      removed.push(...stale.map(({ PK, SK }) => ({ PK, SK })), { PK: v, SK: `F#${c.path}` });
    }
  }
  // Record every key that may exist before writing, so an interrupted sync leaves no orphans.
  await store.write(unions);
  await store.write(puts, dels);
  await store.write(finals);
  await store.write(records, removed);
  const changedFiles = changed.length;
  const written = puts.length;
  const deleted = dels.length;

  return { files: facts.size, changedFiles, written, deleted };
}

type Entry = [pk: string, sk: string, digest: string];

/** Pseudo-path that owns the directory summaries. */
const MAP_OWNER = '\x01map';

export interface SymbolItem extends Sym { id: string; path: string; lang: Lang }

/** Every derived item, grouped by the source file that owns it. */
export function buildItems(v: string, facts: Map<string, Facts>, edges: Edge[]): Map<string, Item[]> {
  const out = new Map<string, Item[]>();
  for (const [path, f] of facts) {
    const items: Item[] = [];
    out.set(path, items);
    for (const sym of f.symbols) {
      const id = symId(path, sym.qname);
      const lower = sym.name.toLowerCase();
      items.push({ PK: v, SK: `S#${id}`, ...strip(sym), id, path, lang: f.lang });
      items.push({ PK: namePK(v, lower), SK: `${lower}#${id}` });
      for (const w of words(sym.name)) items.push({ PK: wordPK(v, w), SK: id });
    }
  }
  const inbound = new Map<string, number>();
  for (const e of edges) {
    const owner = e.src.split('#')[0]!;
    out.get(owner)?.push(
      { PK: outPK(v, e.src), SK: `${e.kind}#${e.dst}`, conf: e.confidence, line: e.line },
      { PK: inPK(v, e.dst), SK: `${e.kind}#${e.src}`, conf: e.confidence, line: e.line },
    );
    if (e.kind !== 'imports' && e.confidence !== 'candidate') inbound.set(e.dst, (inbound.get(e.dst) ?? 0) + 1);
  }
  out.set(MAP_OWNER, directoryItems(v, facts, inbound));
  return out;
}

const strip = (s: Sym) => Object.fromEntries(Object.entries(s).filter(([k, val]) => val !== undefined && k !== 'fields')) as unknown as Sym;

function directoryItems(v: string, facts: Map<string, Facts>, inbound: Map<string, number>): Item[] {
  const dirs = new Map<string, { files: string[]; langs: Set<string>; top: { id: string; n: number; sig: string }[] }>();
  const dir = (d: string) => {
    let x = dirs.get(d);
    if (!x) dirs.set(d, (x = { files: [], langs: new Set(), top: [] }));
    return x;
  };
  dir('');
  for (const [path, f] of facts) {
    if (f.lang === 'config') continue;
    const d = dirOf(path);
    for (let up = d; up; up = dirOf(up)) dir(up);
    const entry = dir(d);
    entry.files.push(path.slice(d ? d.length + 1 : 0));
    entry.langs.add(f.lang);
    if (isTestPath(path)) continue;
    for (const sym of f.symbols) {
      if (sym.parent) continue;
      const id = symId(path, sym.qname);
      const n = (inbound.get(id) ?? 0) + (sym.exported ? 0.5 : 0) + (sym.name === 'main' ? 100 : 0);
      entry.top.push({ id, n, sig: sym.signature });
    }
  }
  return [...dirs].map(([name, x]) => ({
    PK: v, SK: `MAP#${name}/`,
    files: x.files.length, langs: [...x.langs].sort(), names: x.files.sort().slice(0, 40),
    top: x.top.sort((a, b) => b.n - a.n || (a.id < b.id ? -1 : 1)).slice(0, 8).map((t) => t.id),
  }));
}
