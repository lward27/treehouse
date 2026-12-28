/** Shared types. Nothing in src/core may import AWS or MCP code. */

/** Bump when extraction output changes, so cached facts are re-parsed. */
export const PARSER_VERSION = 2;

export type Lang = 'typescript' | 'tsx' | 'javascript' | 'python' | 'rust' | 'go' | 'config';

export type SymbolKind =
  | 'function' | 'method' | 'class' | 'interface' | 'type' | 'enum'
  | 'struct' | 'trait' | 'constant' | 'module' | 'test';

export interface Sym {
  /** Name qualified within the file, e.g. `Session.refresh`. */
  qname: string;
  name: string;
  kind: SymbolKind;
  signature: string;
  doc?: string;
  /** 1-based, inclusive. */
  line: number;
  endLine: number;
  exported: boolean;
  /** qname of the enclosing symbol. */
  parent?: string;
  extends?: string[];
  implements?: string[];
  /** Declared field types, keyed as receivers appear: `this.db`, `self.db`, `.db`. */
  fields?: Record<string, string>;
}

export interface ImportedName { name: string; alias: string }

export interface Import {
  /** Module specifier as written: `./a`, `pkg.mod`, `crate::a::b`, `example.com/x`. */
  spec: string;
  names: ImportedName[];
  /** `import * as ns`, `import a.b as c`, Go package import. */
  namespace?: string;
  /** TypeScript default import binding. */
  default?: string;
  /** `export ... from`, `pub use`. */
  reexport?: boolean;
  /** `export * from`, `from x import *`, `use a::*`. */
  star?: boolean;
  line: number;
}

export interface Ref {
  /** qname of the enclosing symbol, or '' for module level. */
  from: string;
  name: string;
  /** Text left of the dot or `::`, if any. */
  receiver?: string;
  /** Declared or constructed type of the receiver, when visible in this file. */
  receiverType?: string;
  kind: 'call' | 'ref';
  line: number;
}

export interface Facts {
  lang: Lang;
  symbols: Sym[];
  imports: Import[];
  refs: Ref[];
  /** `export default X` / `export { a as b }`: exported name to local name. */
  exportAliases?: Record<string, string>;
  /** Go package clause. */
  packageName?: string;
  /** Raw text, for config files only. */
  text?: string;
  parseErrors?: boolean;
}

export type Confidence = 'exact' | 'inferred' | 'candidate';
export type EdgeKind = 'calls' | 'references' | 'imports' | 'extends' | 'implements';

export interface Edge {
  /** `path#qname`, or `path` for module-level sources and import targets. */
  src: string;
  dst: string;
  kind: EdgeKind;
  confidence: Confidence;
  line: number;
}
