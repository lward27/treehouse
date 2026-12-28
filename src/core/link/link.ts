/**
 * Turn per-file facts into a cross-file graph. A pure function of its input, so
 * linking after an incremental sync gives the same graph as a full rebuild.
 */
import type { Confidence, Edge, EdgeKind, Facts, Ref, Sym } from '../types.ts';
import { dirOf } from '../lang.ts';
import { Modules, type Files } from './modules.ts';

const TYPE_KINDS = new Set(['class', 'interface', 'struct', 'trait', 'enum', 'type']);
/** Method names too generic to guess from the name alone. */
const COMMON = new Set(('get set add push pop map filter reduce forEach then catch log error warn info debug toString ' +
  'join split len append insert remove delete clone unwrap expect into from new iter collect write read close open ' +
  'keys values items format strip replace find some every includes has next send string String Error Errorf Printf Println Sprintf').split(' '));
const MAX_CANDIDATES = 5;
const RANK: Record<Confidence, number> = { exact: 0, inferred: 1, candidate: 2 };

const family = (lang: string) => (lang === 'tsx' || lang === 'javascript' ? 'typescript' : lang);
export const symId = (path: string, qname: string) => `${path}#${qname}`;

type Binding = { symbol: string } | { files: string[] } | { external: true };
interface Def { id: string; path: string; sym: Sym }

class Linker {
  private files: Files;
  private mods: Modules;
  private defs = new Map<string, Def>();
  private top = new Map<string, Map<string, Def>>();
  private methods = new Map<string, Def[]>();
  private types = new Map<string, Def[]>();
  private macros = new Map<string, Def[]>();
  private bindings = new Map<string, Map<string, Binding>>();
  private edges = new Map<string, Edge>();

  constructor(files: Files) {
    this.files = files;
    this.mods = new Modules(files);
    for (const [path, f] of files) {
      const top = new Map<string, Def>();
      this.top.set(path, top);
      for (const sym of f.symbols) {
        const def = { id: symId(path, sym.qname), path, sym };
        this.defs.set(def.id, def);
        if (!sym.parent) top.set(sym.qname, def);
        if (sym.kind === 'method' || (sym.parent && sym.kind === 'test')) push(this.methods, `${family(f.lang)}:${sym.name}`, def);
        if (TYPE_KINDS.has(sym.kind)) push(this.types, `${family(f.lang)}:${sym.name}`, def);
        if (sym.name.endsWith('!')) push(this.macros, sym.name, def);
      }
    }
  }

  run(): Edge[] {
    for (const path of this.files.keys()) this.bind(path);
    for (const [path, f] of this.files) {
      for (const sym of f.symbols) {
        for (const kind of ['extends', 'implements'] as const) {
          for (const base of sym[kind] ?? []) {
            const target = this.findType(path, base);
            if (target) this.edge(symId(path, sym.qname), target.def.id, kind, target.confidence, sym.line);
          }
        }
      }
      for (const ref of f.refs) this.resolveRef(path, f, ref);
    }
    return [...this.edges.values()].sort((a, b) => (a.src + a.dst + a.kind < b.src + b.dst + b.kind ? -1 : 1));
  }

  private edge(src: string, dst: string, kind: EdgeKind, confidence: Confidence, line: number) {
    if (src === dst) return;
    const key = `${src}\0${kind}\0${dst}`;
    const old = this.edges.get(key);
    if (!old || RANK[confidence] < RANK[old.confidence]) this.edges.set(key, { src, dst, kind, confidence, line });
  }

  private bind(path: string) {
    const f = this.files.get(path)!;
    const b = new Map<string, Binding>();
    this.bindings.set(path, b);
    for (const imp of f.imports) {
      const targets = this.mods.resolve(path, imp);
      for (const t of targets) this.edge(path, t, 'imports', 'exact', imp.line);
      const external: Binding = { external: true };
      const whole: Binding = targets.length ? { files: targets } : external;
      if (imp.namespace) b.set(imp.namespace, whole);
      if (imp.default) {
        const d = targets[0] && this.lookupExport(targets[0], 'default');
        b.set(imp.default, d ? { symbol: d.id } : whole);
      }
      for (const { name, alias } of imp.names) {
        let found: Binding | undefined;
        for (const t of targets) {
          const d = this.lookupExport(t, name);
          if (d) { found = { symbol: d.id }; break; }
        }
        // The imported name may itself be a module: `from pkg import mod`, `use crate::a::module`.
        if (!found && f.lang === 'python') {
          const sub = this.mods.python(path, imp.spec.endsWith('.') ? imp.spec + name : `${imp.spec}.${name}`);
          if (sub) { found = { files: [sub] }; this.edge(path, sub, 'imports', 'exact', imp.line); }
        }
        if (!found && f.lang === 'rust') {
          const sub = this.mods.rust(path, imp.spec ? `${imp.spec}::${name}` : name);
          if (sub) { found = { files: [sub] }; this.edge(path, sub, 'imports', 'exact', imp.line); }
        }
        b.set(alias, found ?? (targets.length ? { files: targets } : external));
      }
    }
  }

  /** A name as seen by importers of a file, following re-exports. */
  private lookupExport(path: string, name: string, seen = new Set<string>()): Def | undefined {
    const key = `${path}:${name}`;
    const f = this.files.get(path);
    if (!f || seen.has(key)) return undefined;
    seen.add(key);
    const local = f.exportAliases?.[name] ?? name;
    const own = this.top.get(path)!.get(local);
    if (own) return own;
    for (const imp of f.imports) {
      const named = imp.names.find((n) => n.alias === local);
      // Python re-exports whatever it imports; a TS `export { x }` may forward a plain import.
      const forwards = imp.reexport || f.lang === 'python' || f.exportAliases?.[name] !== undefined;
      if (!forwards) continue;
      if (named) {
        for (const t of this.mods.resolve(path, imp)) {
          const d = this.lookupExport(t, named.name, seen);
          if (d) return d;
        }
      } else if (imp.default === local || imp.star) {
        for (const t of this.mods.resolve(path, imp)) {
          const d = this.lookupExport(t, imp.star ? name : 'default', seen);
          if (d) return d;
        }
      }
    }
    return undefined;
  }

  /** A bare name visible from `path`, without guessing. */
  private visible(path: string, f: Facts, from: string, name: string): Def | undefined {
    // Enclosing functions and modules, innermost first. Class members need a receiver.
    for (let scope = from; scope; scope = scope.slice(0, Math.max(0, scope.lastIndexOf('.')))) {
      const owner = this.defs.get(symId(path, scope));
      if (owner && !TYPE_KINDS.has(owner.sym.kind)) {
        const nested = this.defs.get(symId(path, `${scope}.${name}`));
        if (nested) return nested;
      }
    }
    const own = this.top.get(path)!.get(name);
    if (own) return own;
    const bound = this.bindings.get(path)!.get(name);
    if (bound) return 'symbol' in bound ? this.defs.get(bound.symbol) : undefined;
    for (const imp of f.imports.filter((i) => i.star)) {
      for (const t of this.mods.resolve(path, imp)) {
        const d = this.lookupExport(t, name);
        if (d) return d;
      }
    }
    if (f.lang === 'go') {
      for (const other of this.mods.goPackage(path)) {
        const d = this.top.get(other)!.get(name);
        if (d) return d;
      }
    }
    return undefined;
  }

  private findType(path: string, name: string): { def: Def; confidence: Confidence } | undefined {
    const f = this.files.get(path)!;
    const seen = this.visible(path, f, '', name);
    if (seen && TYPE_KINDS.has(seen.sym.kind)) return { def: seen, confidence: 'exact' };
    if (this.bindings.get(path)!.has(name)) return undefined;
    const all = this.types.get(`${family(f.lang)}:${name}`);
    return all?.length === 1 ? { def: all[0]!, confidence: 'inferred' } : undefined;
  }

  /** A method on a type or one of its bases. */
  private method(type: Def, name: string, depth = 0): Def | undefined {
    const lang = family(this.files.get(type.path)!.lang);
    const owned = (this.methods.get(`${lang}:${name}`) ?? []).filter((m) => m.sym.parent === type.sym.qname);
    const best = owned.find((m) => m.path === type.path)
      ?? owned.find((m) => dirOf(m.path) === dirOf(type.path))
      // Rust allows impl blocks anywhere in the crate, but only if the type name is unambiguous.
      ?? (lang === 'rust' && this.types.get(`${lang}:${type.sym.name}`)?.length === 1 ? owned[0] : undefined);
    if (best) return best;
    if (depth >= 4) return undefined;
    for (const base of [...(type.sym.extends ?? []), ...(type.sym.implements ?? [])]) {
      const t = this.findType(type.path, base);
      const m = t && this.method(t.def, name, depth + 1);
      if (m) return m;
    }
    return undefined;
  }

  /** The class or impl type a symbol belongs to. */
  private enclosingType(path: string, from: string): Def | undefined {
    for (let scope = from; scope.includes('.');) {
      scope = scope.slice(0, scope.lastIndexOf('.'));
      const d = this.defs.get(symId(path, scope));
      if (d && TYPE_KINDS.has(d.sym.kind)) return d;
    }
    // Go methods and Rust impls may live apart from the type declaration.
    const dot = from.indexOf('.');
    return dot > 0 ? this.findType(path, from.slice(0, dot))?.def : undefined;
  }

  private resolveRef(path: string, f: Facts, ref: Ref) {
    const src = ref.from ? symId(path, ref.from) : path;
    const kind: EdgeKind = ref.kind === 'call' ? 'calls' : 'references';
    const emit = (d: Def, c: Confidence) => this.edge(src, d.id, kind, c, ref.line);
    const { receiver, name } = ref;

    if (receiver === undefined) {
      const d = this.visible(path, f, ref.from, name);
      if (d) { if (ref.kind === 'call' || d.sym.kind !== 'constant') emit(d, 'exact'); return; }
      const macro = this.macros.get(name);
      if (macro?.length === 1) emit(macro[0]!, 'candidate');
      return;
    }

    const self = this.enclosingType(path, ref.from);
    const onType = (type: Def | undefined, c: Confidence): boolean => {
      const m = type && this.method(type, name);
      if (m) emit(m, c);
      return !!m;
    };

    if (['this', 'self', 'Self', 'cls'].includes(receiver)) { onType(self, 'exact'); return; }
    if (receiver === 'super') {
      for (const base of self?.sym.extends ?? []) if (onType(this.findType(self!.path, base)?.def, 'exact')) return;
      return;
    }

    // `this.db.query()`, `self.db.query()`, Go's `s.db.Query()`: follow the field's declared type.
    const dot = receiver.lastIndexOf('.');
    if (dot > 0) {
      const head = receiver.slice(0, dot);
      const tail = receiver.slice(dot + 1);
      const headType = ['this', 'self'].includes(head) ? self
        : f.lang === 'go' ? this.typeNamed(path, ref, head) : undefined;
      const fieldType = headType?.sym.fields?.[f.lang === 'go' ? `.${tail}` : receiver];
      if (fieldType && onType(this.findType(headType!.path, fieldType)?.def, 'inferred')) return;
    }
    if (self?.sym.fields?.[receiver] && onType(this.findType(self.path, self.sym.fields[receiver]!)?.def, 'inferred')) return;

    if (ref.receiverType) {
      const t = this.findType(path, ref.receiverType);
      if (t) { if (onType(t.def, 'inferred')) return; }
      else return; // A known external type: do not guess.
    }

    const bound = this.bindings.get(path)!.get(receiver);
    if (bound) {
      if ('external' in bound) return;
      if ('symbol' in bound) { onType(this.defs.get(bound.symbol), 'exact'); return; }
      for (const file of bound.files) {
        const d = this.lookupExport(file, name);
        if (d) { emit(d, 'exact'); return; }
      }
      return;
    }

    if (f.lang === 'rust' && /^[\w:]+$/.test(receiver)) {
      const parts = receiver.split('::');
      const first = this.bindings.get(path)!.get(parts[0]!);
      let file = this.mods.rust(path, receiver);
      if (!file && first && 'files' in first) {
        const base = first.files[0]!;
        file = parts.length === 1 ? base : this.mods.rust(base, ['self', ...parts.slice(1)].join('::'));
      }
      const d = file && this.lookupExport(file, name);
      if (d) { emit(d, 'exact'); return; }
      if (parts.length > 1) {
        const type = parts.at(-1)!;
        const modFile = this.mods.rust(path, parts.slice(0, -1).join('::'));
        const td = modFile ? this.lookupExport(modFile, type) : undefined;
        if (onType(td, 'exact')) return;
      }
    }

    const named = this.visible(path, f, ref.from, receiver);
    if (named && TYPE_KINDS.has(named.sym.kind)) { onType(named, 'exact'); return; }

    // A name merely passed along is too weak a signal to guess from.
    if (ref.kind === 'ref' || COMMON.has(name)) return;
    const candidates = this.methods.get(`${family(f.lang)}:${name}`) ?? [];
    if (candidates.length && candidates.length <= MAX_CANDIDATES) for (const c of candidates) emit(c, 'candidate');
  }

  private typeNamed(path: string, ref: Ref, variable: string): Def | undefined {
    // The extractor records types for plain receivers; recover `s` in `s.db` from the method's owner.
    const owner = ref.from.split('.')[0]!;
    const sig = this.defs.get(symId(path, ref.from))?.sym.signature ?? '';
    const m = new RegExp(`\\b${variable.replace(/\W/g, '')}\\s+\\*?(\\w+)`).exec(sig);
    return this.findType(path, m?.[1] ?? owner)?.def;
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

export const link = (files: Files): Edge[] => new Linker(files).run();
