/** Read side: each function answers one tool call as compact text lines. */
import type { Item, Store } from './store.ts';
import type { SymbolItem } from './indexer.ts';
import { readOne } from './blobs.ts';
import { isTestPath } from './lang.ts';
import { inPK, namePK, outPK, refKey, repoKey, sourcePK, view, wordPK, words } from './keys.ts';

export interface Target { repo?: string; ref?: string }
export interface View { repo: string; ref: string; v: string; meta: Item }

export class QueryError extends Error {}

const branchOf = (ref: string) => ref.split('~')[0]!;

export async function openView(store: Store, t: Target, now = Date.now()): Promise<View & { header: string }> {
  let repo = t.repo;
  const repos = await store.query('REPO');
  if (!repos.length) throw new QueryError('nothing is indexed yet: run `treehouse sync` in a repository');
  if (!repo) {
    if (repos.length > 1) throw new QueryError(`several repositories are indexed, pass "repo": ${repos.map((r) => r.SK).join(', ')}`);
    repo = repos[0]!.SK;
  } else if (!(await store.get(repoKey(repo)))) {
    const near = repos.map((r) => r.SK).filter((r) => r.endsWith(`/${repo}`));
    if (near.length !== 1) throw new QueryError(`unknown repository "${repo}". Indexed: ${repos.map((r) => r.SK).join(', ')}`);
    repo = near[0]!;
  }
  const refs = (await store.query(`R#${repo}`, { prefix: 'REF#' })).filter((r) => r.generation !== undefined);
  const byName = new Map(refs.map((r) => [r.SK.slice(4), r]));
  // Asked-for workspace, then its branch, then the default branch, then the freshest.
  const wanted = [t.ref, t.ref && branchOf(t.ref), 'main', 'master'].find((r): r is string => !!r && byName.has(r))
    ?? [...byName].sort((a, b) => (b[1].updatedAt as number) - (a[1].updatedAt as number))[0]?.[0];
  if (!wanted) throw new QueryError(`${repo} has no finished sync yet`);
  const meta = (await store.get(refKey(repo, wanted)))!;
  const age = Math.max(0, Math.round((now - (meta.updatedAt as number)) / 60_000));
  const ago = age < 1 ? 'just now' : age < 120 ? `${age} min ago` : age < 2880 ? `${Math.round(age / 60)} h ago` : `${Math.round(age / 1440)} d ago`;
  let header = `${repo}@${wanted} gen ${meta.generation}, synced ${ago}`;
  if (t.ref && t.ref !== wanted) header += ` (no index for ${t.ref})`;
  if (((meta.lockUntil as number | undefined) ?? 0) > now) header += ' - SYNC RUNNING, results may be mixed';
  return { repo, ref: wanted, v: view(repo, wanted), meta, header };
}

/** Cut to a token budget on line boundaries; the cursor is the next line number. */
export function paginate(header: string, lines: string[], maxTokens = 2000, cursor = 0): string {
  const budget = Math.max(200, maxTokens) * 4;
  const out = [header];
  let used = header.length;
  let i = Math.max(0, cursor);
  for (; i < lines.length; i++) {
    const room = budget - used;
    if (lines[i]!.length + 1 > room) {
      if (out.length > 1) break;
      out.push(`${lines[i]!.slice(0, Math.max(0, room))}\n[line truncated: raise max_tokens]`);
      i++;
      break;
    }
    out.push(lines[i]!);
    used += lines[i]!.length + 1;
  }
  if (i < lines.length) out.push(`[${lines.length - i} more lines: pass cursor=${i}]`);
  return out.join('\n');
}

const symbolLine = (s: SymbolItem) => `  ${s.id}  L${s.line}-${s.endLine}  ${s.signature}`;

export async function symbols(store: Store, v: string, ids: string[]): Promise<SymbolItem[]> {
  const unique = [...new Set(ids)];
  const rows = await store.getMany(unique.map((id) => ({ PK: v, SK: `S#${id}` })));
  const byId = new Map(rows.map((r) => [(r as unknown as SymbolItem).id, r as unknown as SymbolItem]));
  return unique.map((id) => byId.get(id)).filter((s): s is SymbolItem => !!s);
}

export async function listRepos(store: Store): Promise<string[]> {
  return (await store.query('REPO')).map((r) => r.SK);
}

export async function status(store: Store, t: Target): Promise<string[]> {
  if (!t.repo) return ['indexed repositories:', ...(await listRepos(store)).map((r) => `  ${r}`)];
  const v = await openView(store, t);
  // Files starting with \x01 are bookkeeping for derived data, not source files.
  const files = (await store.query(v.v, { prefix: 'F#' })).filter((f) => !f.SK.startsWith('F#\x01'));
  const count = new Map<string, number>();
  for (const f of files) count.set(f.lang as string, (count.get(f.lang as string) ?? 0) + 1);
  const bad = files.filter((f) => f.parseErrors).map((f) => f.SK.slice(2));
  const refs = await store.query(`R#${v.repo}`, { prefix: 'REF#' });
  return [
    v.header,
    `refs: ${refs.map((r) => r.SK.slice(4)).join(', ')}`,
    `commit: ${v.meta.commit ?? 'unknown'}`,
    `files: ${files.length} (${[...count].map(([l, n]) => `${l} ${n}`).join(', ')})`,
    `symbols: ${files.reduce((n, f) => n + ((f.symbols as number | undefined) ?? 0), 0)}`,
    ...(bad.length ? [`files with syntax errors (partly indexed): ${bad.length}`, ...bad.slice(0, 20).map((p) => `  ${p}`)] : []),
  ];
}

export async function repoMap(store: Store, v: View, path = '', depth = 2): Promise<string[]> {
  const base = path ? `${path.replace(/\/$/, '')}/` : '';
  const rows = await store.query(v.v, { prefix: `MAP#${base === '' ? '' : base}` });
  const lines: string[] = [];
  // Depth is counted below `path`. Folders deeper than that are named under their nearest shown parent.
  const limit = depth + (base ? base.split('/').length - 1 : 0);
  const shown: { r: Item; dir: string }[] = [];
  const hidden = new Map<string, { dir: string; files: number }[]>();
  for (const r of rows) {
    const dir = r.SK.slice(4, -1);
    const parts = dir ? dir.split('/') : [];
    if (parts.length <= limit) { shown.push({ r, dir }); continue; }
    if (!(r.files as number)) continue;
    const parent = parts.slice(0, limit).join('/');
    const list = hidden.get(parent) ?? hidden.set(parent, []).get(parent)!;
    list.push({ dir, files: r.files as number });
  }
  shown.sort((a, b) => (a.dir < b.dir ? -1 : 1));
  const syms = new Map((await symbols(store, v.v, shown.flatMap(({ r }) => r.top as string[]))).map((s) => [s.id, s]));
  for (const { r, dir } of shown) {
    if (r.files as number) {
      lines.push(`${dir || '.'}/  ${r.files} files (${(r.langs as string[]).join(', ')}): ${(r.names as string[]).slice(0, 8).join(' ')}${(r.files as number) > 8 ? ' ...' : ''}`);
      for (const id of r.top as string[]) {
        const s = syms.get(id);
        if (s) lines.push(`  ${s.id.slice(dir ? dir.length + 1 : 0)}  ${s.kind}`);
      }
    } else if (dir) lines.push(`${dir}/`);
    const below = hidden.get(dir);
    if (below) lines.push(notShown(dir, below));
  }
  return lines.length ? lines : [`no indexed directory "${path}"`];
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function notShown(parent: string, below: { dir: string; files: number }[]): string {
  const sorted = below.sort((a, b) => (a.dir < b.dir ? -1 : 1));
  const names = sorted.slice(0, 6).map((b) => `${b.dir.slice(parent ? parent.length + 1 : 0)}/ (${b.files})`);
  if (sorted.length > names.length) names.push(`and ${sorted.length - names.length} more`);
  const files = sorted.reduce((n, b) => n + b.files, 0);
  return `  + not shown: ${count(sorted.length, 'folder')} with ${count(files, 'file')} below: ${names.join(', ')}. Pass path="${parent || sorted[0]!.dir.split('/')[0]}" or a larger depth.`;
}

export async function outline(store: Store, v: View, path: string): Promise<string[]> {
  const clean = path.replace(/^\.\/|\/$/g, '');
  let files = [clean];
  if (!(await store.get({ PK: v.v, SK: `F#${clean}` }))) {
    files = (await store.query(v.v, { prefix: `F#${clean === '.' || !clean ? '' : `${clean}/`}`, limit: 60 })).map((f) => f.SK.slice(2)).filter((f) => !f.startsWith('\x01'));
  }
  if (!files.length) return [`no indexed file or directory "${path}"`];
  const lines: string[] = [];
  for (const file of files) {
    const rows = (await store.query(v.v, { prefix: `S#${file}#` })) as unknown as SymbolItem[];
    if (!rows.length && files.length > 1) continue;
    lines.push(file);
    for (const s of rows.sort((a, b) => a.line - b.line)) {
      lines.push(`${'  '.repeat(s.qname.split('.').length)}${s.line}: ${s.signature}${s.doc ? `  // ${s.doc}` : ''}`);
    }
    if (!rows.length) lines.push('  (no symbols)');
  }
  return lines;
}

export async function find(
  store: Store, v: View, query: string, o: { kind?: string; lang?: string; path?: string; limit?: number } = {},
): Promise<SymbolItem[]> {
  const limit = o.limit ?? 30;
  if (query.includes('#')) return symbols(store, v.v, [query]);
  const lower = query.toLowerCase().replace(/^.*(\.|::)/, '');
  const ids: string[] = [];
  if (lower.length >= 2) {
    const rows = await store.query(namePK(v.v, lower), { prefix: lower, limit: 200 });
    const id = (sk: string) => sk.slice(sk.indexOf('#') + 1);
    // Exact name before longer names that merely start with the query.
    ids.push(...rows.filter((r) => r.SK.startsWith(`${lower}#`)).map((r) => id(r.SK)));
    ids.push(...rows.filter((r) => !r.SK.startsWith(`${lower}#`)).map((r) => id(r.SK)));
  }
  const terms = [...new Set(query.split(/\s+/).flatMap(words))];
  if (terms.length && ids.length < limit) {
    const sets = await Promise.all(terms.map(async (w) => (await store.query(wordPK(v.v, w), { limit: 1000 })).map((r) => r.SK)));
    ids.push(...sets.reduce((a, b) => { const s = new Set(b); return a.filter((x) => s.has(x)); }));
  }
  let found = await symbols(store, v.v, ids.slice(0, 300));
  if (query.includes('.') || query.includes('::')) {
    const q = query.replace(/::/g, '.').toLowerCase();
    const exact = found.filter((s) => s.qname.toLowerCase().endsWith(q));
    if (exact.length) found = exact;
  }
  return found.filter((s) => (!o.kind || s.kind === o.kind) && (!o.lang || s.lang.startsWith(o.lang === 'tsx' ? 'tsx' : o.lang))
    && (!o.path || s.path.startsWith(o.path))).slice(0, limit);
}

export async function findSymbolLines(store: Store, v: View, query: string, o: Parameters<typeof find>[3]) {
  const found = await find(store, v, query, o);
  return found.length ? found.map((s) => `${symbolLine(s)}  [${s.kind}]`) : [`no symbol matches "${query}"`];
}

/** Accept a symbol id, or a name that identifies exactly one symbol. */
async function resolveSymbol(store: Store, v: View, ref: string): Promise<SymbolItem> {
  if (ref.includes('#')) {
    const [s] = await symbols(store, v.v, [ref]);
    if (s) return s;
    throw new QueryError(`no symbol "${ref}" in ${v.repo}@${v.ref}`);
  }
  const found = await find(store, v, ref, { limit: 10 });
  const name = ref.replace(/^.*(\.|::)/, '').toLowerCase();
  const exact = found.filter((s) => s.name.toLowerCase() === name);
  if (exact.length === 1) return exact[0]!;
  const list = (exact.length ? exact : found).map((s) => symbolLine(s)).join('\n');
  throw new QueryError(list ? `"${ref}" is ambiguous, pass an id:\n${list}` : `no symbol matches "${ref}"`);
}

export async function source(store: Store, v: View, refs: string[]): Promise<string[]> {
  const lines: string[] = [];
  const cache = new Map<string, string[]>();
  for (const ref of refs.slice(0, 20)) {
    let s: SymbolItem;
    try { s = await resolveSymbol(store, v, ref); } catch (err) {
      if (!(err instanceof QueryError)) throw err;
      lines.push(err.message);
      continue;
    }
    let text = cache.get(s.path);
    if (!text) {
      const file = await store.get({ PK: v.v, SK: `F#${s.path}` });
      const raw = file && await readOne(store, sourcePK(file.hash as string), 'SRC');
      if (raw === undefined) { lines.push(`source missing for ${s.path}`); continue; }
      cache.set(s.path, (text = raw.split('\n')));
    }
    lines.push(`=== ${s.id}  L${s.line}-${s.endLine}`, ...text.slice(s.line - 1, s.endLine));
  }
  return lines;
}

interface Hop { id: string; kind: string; conf: string; line: number }

async function neighbours(store: Store, v: View, id: string, direction: 'in' | 'out', kinds: string[]): Promise<Hop[]> {
  const pk = direction === 'in' ? inPK(v.v, id) : outPK(v.v, id);
  const rows = await Promise.all(kinds.map((k) => store.query(pk, { prefix: `${k}#`, limit: 200 })));
  return rows.flat().map((r) => {
    const cut = r.SK.indexOf('#');
    return { id: r.SK.slice(cut + 1), kind: r.SK.slice(0, cut), conf: r.conf as string, line: r.line as number };
  });
}

export type Direction = 'callers' | 'callees' | 'imports' | 'importers';

export async function trace(store: Store, v: View, target: string, direction: Direction, depth = 1): Promise<string[]> {
  const files = direction === 'imports' || direction === 'importers';
  let start: string;
  if (files) {
    start = target.split('#')[0]!.replace(/^\.\//, '');
    if (!(await store.get({ PK: v.v, SK: `F#${start}` }))) return [`no indexed file "${start}"`];
  } else start = (await resolveSymbol(store, v, target)).id;
  const way = direction === 'callers' || direction === 'importers' ? 'in' : 'out';
  const kinds = files ? ['imports'] : way === 'in' ? ['calls', 'references', 'extends', 'implements'] : ['calls', 'references', 'extends', 'implements'];
  const lines = [`${direction} of ${start}`];
  const seen = new Set([start]);
  let total = 0;
  async function visit(id: string, level: number) {
    for (const h of await neighbours(store, v, id, way, kinds)) {
      if (total >= 300) return;
      total++;
      const repeat = seen.has(h.id);
      // For incoming edges the line is in the neighbour's file; for outgoing, in ours.
      const at = files ? `:${h.line}` : ` L${h.line}`;
      lines.push(`${'  '.repeat(level)}${h.id}${at}  ${h.kind === 'calls' || files ? '' : `${h.kind} `}${h.conf}${repeat ? ' (seen)' : ''}`);
      seen.add(h.id);
      if (!repeat && level < Math.min(depth, 3)) await visit(h.id, level + 1);
    }
  }
  await visit(start, 1);
  if (total >= 300) lines.push('[stopped at 300 edges: trace a narrower symbol or lower depth]');
  if (lines.length === 1) lines.push('  none found');
  return lines;
}

/** Changed line ranges per file, from a unified diff. */
export function parseDiff(diff: string): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>();
  let file: string | undefined;
  let oldFile: string | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- ')) oldFile = line.slice(4).replace(/^a\//, '').split('\t')[0];
    else if (line.startsWith('+++ ')) {
      const p = line.slice(4).replace(/^b\//, '').split('\t')[0]!;
      file = p === '/dev/null' ? oldFile : p;
      if (file) out.set(file, out.get(file) ?? []);
    } else if (file) {
      // The index holds the pre-change file, so use the old-side range.
      const m = /^@@ -(\d+)(?:,(\d+))?/.exec(line);
      if (m) out.get(file)!.push([Number(m[1]), Number(m[1]) + Math.max(0, Number(m[2] ?? 1) - 1)]);
    }
  }
  return out;
}

export async function impact(
  store: Store, v: View, input: { symbols?: string[]; paths?: string[]; diff?: string; depth?: number },
): Promise<string[]> {
  const seeds = new Set<string>();
  const notes: string[] = [];
  for (const s of input.symbols ?? []) seeds.add((await resolveSymbol(store, v, s)).id);
  const targets = new Map<string, [number, number][]>((input.paths ?? []).map((p) => [p, []]));
  for (const [p, ranges] of parseDiff(input.diff ?? '')) targets.set(p, ranges);
  for (const [path, ranges] of targets) {
    const rows = (await store.query(v.v, { prefix: `S#${path}#` })) as unknown as SymbolItem[];
    const touched = ranges.length ? rows.filter((s) => ranges.some(([a, b]) => s.line <= b && s.endLine >= a)) : rows;
    // A class is not "changed" merely because one of its methods is.
    const leaves = touched.filter((s) => !touched.some((c) => c.parent === s.qname));
    for (const s of leaves) seeds.add(s.id);
    if (!ranges.length || !leaves.length) seeds.add(path);
    if (!rows.length) notes.push(`not indexed or no symbols: ${path}`);
  }
  if (!seeds.size) return ['nothing to analyse: pass symbols, paths or a diff'];
  const found = new Map<string, { depth: number; conf: string; via: string }>();
  let frontier = [...seeds];
  const depth = Math.min(input.depth ?? 2, 3);
  for (let level = 1; level <= depth && frontier.length && found.size < 300; level++) {
    const next: string[] = [];
    for (const id of frontier.slice(0, 100)) {
      const kinds = id.includes('#') ? ['calls', 'references', 'extends', 'implements'] : ['imports'];
      for (const h of await neighbours(store, v, id, 'in', kinds)) {
        if (seeds.has(h.id) || found.has(h.id) || found.size >= 300) continue;
        found.set(h.id, { depth: level, conf: h.conf, via: id });
        next.push(h.id);
      }
    }
    frontier = next;
  }
  const byFile = new Map<string, string[]>();
  for (const [id, hit] of found) {
    const [file, qname] = id.split('#') as [string, string?];
    const list = byFile.get(file) ?? byFile.set(file, []).get(file)!;
    list.push(`  ${qname ?? '(module)'}  depth ${hit.depth} ${hit.conf}, via ${hit.via}`);
  }
  const marked = new Set((await symbols(store, v.v, [...found.keys()].filter((id) => id.includes('#'))))
    .filter((s) => s.kind === 'test' || s.name.startsWith('test_')).map((s) => s.path));
  const tests = [...byFile.keys()].filter((f) => isTestPath(f) || marked.has(f));
  return [
    `changed: ${[...seeds].slice(0, 20).join(', ')}${seeds.size > 20 ? ` and ${seeds.size - 20} more` : ''}`,
    `affected: ${found.size} dependents in ${byFile.size} files (depth ${depth})`,
    tests.length ? `tests reaching them: ${tests.join(', ')}` : 'tests reaching them: none found',
    ...[...byFile].sort().flatMap(([f, l]) => [f, ...l]),
    ...notes,
  ];
}
