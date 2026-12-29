import { describe, expect, it } from 'vitest';
import type { Doc, Embedder } from '../src/core/embed.ts';
import { quantize } from '../src/core/embed.ts';
import { indexSearch } from '../src/core/search.ts';
import { tokens } from '../src/core/sparse.ts';
import { MemoryStore } from '../src/core/store.ts';
import { runTool } from '../src/core/tools.ts';
import { index } from './helpers.ts';

/** A stand-in model: one dimension per concept, so "meaning" is predictable. */
const CONCEPTS = [/retry|again|backoff/i, /password|credential|login/i, /colour|color|paint/i];
function fake(id = 'fake@3') {
  const seen: Doc[] = [];
  const vector = (s: string) => CONCEPTS.map((c) => (c.test(s) ? 1 : 0.01));
  const embedder: Embedder = {
    id, dims: 3,
    async documents(docs) { seen.push(...docs); return docs.map((d) => vector(d.text)); },
    async query(q) { return vector(q); },
  };
  return { embedder, seen };
}

const FILES = {
  'net.py': 'def send(x):\n    """Send, with backoff."""\n    return x\n',
  'auth.ts': 'export function check(password: string) { return password.length > 0; }\n',
  'ui.go': 'package ui\n\nfunc Draw(color string) string { return color }\n',
};
const target = { repo: 'test/repo', ref: 'main' };

async function setup(files: Record<string, string> = FILES) {
  const store = new MemoryStore();
  await index(store, files);
  return store;
}
const search = async (store: MemoryStore, embedder: Embedder | undefined, query: string, extra = {}) =>
  (await runTool(store, 'search_code', { query, ...extra }, { embedder })).text.split('\n');

describe('code search', () => {
  it('ranks by meaning across languages and filters by path', async () => {
    const store = await setup();
    const { embedder } = fake();
    expect(await indexSearch(store, embedder, target)).toEqual({ files: 3, symbols: 3, computed: 3, remaining: 0 });
    expect((await search(store, embedder, 'try again'))[1]).toContain('net.py#send');
    expect((await search(store, embedder, 'login credential'))[1]).toContain('auth.ts#check');
    expect((await search(store, embedder, 'paint it'))[1]).toContain('ui.go#Draw');
    expect((await search(store, embedder, 'paint it', { path: 'auth' })).join()).not.toContain('ui.go');
  });

  it('only embeds what changed, and forgets deleted files', async () => {
    const store = await setup();
    const { embedder, seen } = fake();
    await indexSearch(store, embedder, target);
    const { 'ui.go': _gone, ...rest } = FILES;
    await index(store, { ...rest, 'net.py': `${FILES['net.py']}\ndef paint():\n    return 1\n` });
    seen.length = 0;
    const r = await indexSearch(store, embedder, target);
    expect(r).toMatchObject({ files: 1, symbols: 2, computed: 1, remaining: 0 });
    expect(seen.map((d) => d.title)).toEqual(['net.py paint']);
    expect((await search(store, embedder, 'paint it')).join()).not.toContain('ui.go');
  });

  it('says when vectors are behind, and works in bounded steps', async () => {
    const store = await setup();
    const { embedder } = fake();
    let now = 0;
    const r = await indexSearch(store, embedder, target, 10, () => (now += 100));
    expect(r).toMatchObject({ files: 1, remaining: 2 });
    expect((await search(store, embedder, 'retry'))[1]).toContain('covers 1 of 3 files');
    await indexSearch(store, embedder, target);
    expect((await search(store, embedder, 'retry')).join()).not.toContain('covers');
  });

  it('keeps vectors of different models apart', async () => {
    const store = await setup();
    await indexSearch(store, fake().embedder, target);
    const next = fake('other@3');
    expect((await search(store, next.embedder, 'retry'))[1]).toContain('covers 0 of 3 files');
    expect(await indexSearch(store, next.embedder, target)).toMatchObject({ files: 3, computed: 3 });
  });

  it('searches by keyword without a model, and adds vectors once there is one', async () => {
    const store = await setup();
    expect(await indexSearch(store, undefined, target)).toMatchObject({ files: 3, computed: 0, remaining: 0 });
    expect((await search(store, undefined, 'password length'))[1]).toContain('auth.ts#check');
    expect(await indexSearch(store, fake().embedder, target)).toMatchObject({ files: 3, computed: 3 });
    expect(await indexSearch(store, undefined, target)).toMatchObject({ files: 0 });
  });

  it('keeps keyword search working when the model is unreachable', async () => {
    const store = await setup();
    const down: Embedder = { id: 'fake@3', dims: 3, documents: async () => { throw new Error('connection refused'); }, query: async () => { throw new Error('connection refused'); } };
    expect(await indexSearch(store, down, target)).toMatchObject({ files: 3, remaining: 3, error: 'connection refused' });
    const lines = await search(store, down, 'password');
    expect(lines.join('\n')).toContain('keyword results only');
    expect(lines.join('\n')).toContain('auth.ts#check');
  });

  it('splits identifiers into words', () => {
    expect(tokens('maxRetryCount HTTPServer parse_files retries')).toEqual(
      ['max', 'retry', 'count', 'maxretrycount', 'http', 'server', 'httpserver', 'parse', 'file', 'parsefile', 'retry']);
  });

  it('quantizes to the configured size', () => {
    expect([...quantize([0.5, -0.25, 9], 2)]).toEqual([127, -63]);
    expect(() => quantize([1], 2)).toThrow();
  });
});
