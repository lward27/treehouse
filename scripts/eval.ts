// Index a repository into memory and report graph quality and timing. No cluster needed.
// usage: node scripts/eval.ts <repo-dir> [tool '{"json":"args"}']
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Extractor } from '../src/core/extract/parser.ts';
import { commit, upload } from '../src/core/indexer.ts';
import { MemoryStore } from '../src/core/store.ts';
import { runTool } from '../src/core/tools.ts';
import { scan } from '../src/cli/repo.ts';

const [dir = '.', tool, args = '{}'] = process.argv.slice(2);
const extractor = new Extractor(async (f) => readFileSync(join(f.startsWith('web-') ? 'node_modules/web-tree-sitter' : 'node_modules/@vscode/tree-sitter-wasm/wasm', f)));
const store = new MemoryStore();
const { files, read } = scan(dir);
let t = Date.now();
const up = await upload(store, extractor, files.map((f) => ({ path: f.path, content: read(f.path) })));
const parseMs = Date.now() - t;
t = Date.now();
const r = await commit(store, { repo: 'eval/repo', ref: 'main', files });
const linkMs = Date.now() - t;
if (tool) console.log((await runTool(store, tool, JSON.parse(args))).text);
else {
  const all = store.dump();
  const out = all.filter((i) => i.PK.includes('#O#'));
  const by = (conf: string) => out.filter((i) => i.conf === conf).length;
  const bad = all.filter((i) => i.SK.startsWith('F#') && i.parseErrors).map((i) => i.SK.slice(2));
  console.log({ files: r.files, parseMs, linkMs, items: r.written, symbols: all.filter((i) => i.SK.startsWith('S#')).length,
    edges: { exact: by('exact'), inferred: by('inferred'), candidate: by('candidate') }, failed: up.failed.slice(0, 3), syntaxErrors: bad.slice(0, 5) });
}
