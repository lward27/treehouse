import { Language, Parser, type Node } from 'web-tree-sitter';
import type { Facts, Lang } from '../types.ts';
import { extractJs } from './javascript.ts';
import { extractPython } from './python.ts';
import { extractRust } from './rust.ts';
import { extractGo } from './go.ts';

export type Grammar = Exclude<Lang, 'config'>;
/** Supplies wasm bytes, so the core does not care where grammars live. */
export type WasmLoader = (file: string) => Promise<Uint8Array>;

export class Extractor {
  private parsers = new Map<Grammar, Parser>();
  private init?: Promise<void>;
  private load: WasmLoader;
  constructor(load: WasmLoader) { this.load = load; }

  private async parser(lang: Grammar): Promise<Parser> {
    this.init ??= (async () => {
      const core = await this.load('web-tree-sitter.wasm');
      await Parser.init({ wasmBinary: core });
    })();
    await this.init;
    let p = this.parsers.get(lang);
    if (!p) {
      p = new Parser();
      p.setLanguage(await Language.load(await this.load(`tree-sitter-${lang}.wasm`)));
      this.parsers.set(lang, p);
    }
    return p;
  }

  async extract(lang: Lang, source: string): Promise<Facts> {
    if (lang === 'config') return { lang, symbols: [], imports: [], refs: [], text: source };
    const tree = (await this.parser(lang)).parse(source);
    if (!tree) return { lang, symbols: [], imports: [], refs: [], parseErrors: true };
    try {
      const facts: Facts = { lang, symbols: [], imports: [], refs: [] };
      const run: Record<Grammar, (root: Node, f: Facts) => void> = {
        typescript: extractJs, tsx: extractJs, javascript: extractJs,
        python: extractPython, rust: extractRust, go: extractGo,
      };
      run[lang](tree.rootNode, facts);
      if (tree.rootNode.hasError) facts.parseErrors = true;
      return facts;
    } finally {
      tree.delete();
    }
  }
}
