import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Extractor } from '../src/core/extract/parser.ts';
import { commit, plan, sha256, upload } from '../src/core/indexer.ts';
import type { Store } from '../src/core/store.ts';

export const extractor = new Extractor(async (f) => readFileSync(join(f.startsWith('web-') ? 'node_modules/web-tree-sitter' : 'node_modules/@vscode/tree-sitter-wasm/wasm', f)));

export function load(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const full = join(e.parentPath, e.name);
    out[relative(dir, full)] = readFileSync(full, 'utf8');
  }
  return out;
}

export async function index(store: Store, files: Record<string, string>, repo = 'test/repo', ref = 'main', now?: number) {
  const manifest = Object.entries(files).map(([path, content]) => ({ path, hash: sha256(content) }));
  const missing = new Set(await plan(store, manifest));
  const todo = manifest.filter((f) => missing.has(f.hash)).map((f) => ({ path: f.path, content: files[f.path]! }));
  const up = await upload(store, extractor, todo);
  const result = await commit(store, { repo, ref, files: manifest, now });
  return { ...result, parsed: up.parsed, failed: up.failed };
}
