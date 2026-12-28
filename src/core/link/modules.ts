/** Per-language module resolution: import specifier -> files in the repository. */
import type { Facts, Import } from '../types.ts';
import { dirOf, joinPath } from '../lang.ts';

export type Files = Map<string, Facts>;

const JS_EXT = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

const parseJsonc = (text: string): any => {
  const stripped = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str) => str ?? '')
    .replace(/,(\s*[}\]])/g, '$1');
  try { return JSON.parse(stripped); } catch { return undefined; }
};

const under = (dir: string, path: string) => dir === '' || path === dir || path.startsWith(`${dir}/`);
const nearest = <T extends { dir: string }>(list: T[], path: string): T | undefined =>
  list.filter((x) => under(x.dir, path)).sort((a, b) => b.dir.length - a.dir.length)[0];

export class Modules {
  private files: Files;
  private tsconfigs: { dir: string; baseUrl?: string; paths: [string, string[]][] }[] = [];
  private npm: { dir: string; name: string; main?: string }[] = [];
  private goMods: { dir: string; module: string }[] = [];
  private crates: { dir: string; name: string }[] = [];
  private pyRoots = new Set<string>(['', 'src']);
  private goDirs = new Map<string, string[]>();

  constructor(files: Files) {
    this.files = files;
    // The parent of a top-level package is an import root, whether or not a config file says so.
    for (const path of files.keys()) {
      if (!path.endsWith('/__init__.py')) continue;
      const parent = dirOf(dirOf(path));
      if (!files.has(parent ? `${parent}/__init__.py` : '__init__.py')) this.pyRoots.add(parent);
    }
    for (const [path, f] of files) {
      const dir = dirOf(path);
      const base = path.slice(path.lastIndexOf('/') + 1);
      if (f.lang === 'go') (this.goDirs.get(dir) ?? this.goDirs.set(dir, []).get(dir)!).push(path);
      if (f.lang !== 'config' || f.text === undefined) continue;
      if (/^(ts|js)config.*\.json$/.test(base)) {
        const c = parseJsonc(f.text)?.compilerOptions;
        if (!c?.paths && !c?.baseUrl) continue;
        const baseUrl = c.baseUrl === undefined ? undefined : joinPath(dir, c.baseUrl);
        this.tsconfigs.push({ dir, baseUrl, paths: Object.entries(c.paths ?? {}) as [string, string[]][] });
      } else if (base === 'package.json') {
        const p = parseJsonc(f.text);
        if (typeof p?.name !== 'string') continue;
        const dot = p.exports?.['.'] ?? p.exports;
        const main = typeof dot === 'string' ? dot : dot?.types ?? dot?.import ?? dot?.default ?? p.types ?? p.main;
        this.npm.push({ dir, name: p.name, main: typeof main === 'string' ? main : undefined });
      } else if (base === 'go.mod') {
        const m = /^module\s+(\S+)/m.exec(f.text);
        if (m) this.goMods.push({ dir, module: m[1]! });
      } else if (base === 'Cargo.toml') {
        const m = /\[package\][^[]*?^name\s*=\s*"([^"]+)"/ms.exec(f.text);
        if (m) this.crates.push({ dir, name: m[1]!.replace(/-/g, '_') });
      } else if (base === 'pyproject.toml') {
        this.pyRoots.add(dir);
        this.pyRoots.add(joinPath(dir, 'src')!);
      }
    }
  }

  /** Files in the same Go package. */
  goPackage(path: string): string[] { return this.goDirs.get(dirOf(path)) ?? []; }

  /** Files an import refers to; empty when it is external. */
  resolve(from: string, imp: Import): string[] {
    switch (this.files.get(from)!.lang) {
      case 'python': return one(this.python(from, imp.spec));
      case 'rust':
        return one(imp.spec.startsWith('mod::') ? this.rustChild(from, imp.spec.slice(5)) : this.rust(from, imp.spec));
      case 'go': return this.go(imp.spec);
      default: return one(this.js(from, imp.spec));
    }
  }

  private firstFile(candidates: (string | undefined)[]): string | undefined {
    return candidates.find((c): c is string => c !== undefined && this.files.has(c));
  }

  private jsFile(p: string | undefined): string | undefined {
    if (p === undefined) return undefined;
    const bare = p.replace(/\.(m|c)?jsx?$/, '');
    return this.firstFile([p, ...JS_EXT.map((e) => bare + e), ...JS_EXT.map((e) => joinPath(p, `index${e}`))]);
  }

  private js(from: string, spec: string): string | undefined {
    if (spec.startsWith('.')) return this.jsFile(joinPath(dirOf(from), spec));
    const cfg = nearest(this.tsconfigs, from);
    if (cfg) {
      for (const [pattern, targets] of cfg.paths) {
        const [pre, post = ''] = pattern.split('*');
        const star = pattern.includes('*');
        if (star ? !(spec.startsWith(pre!) && spec.endsWith(post)) : spec !== pattern) continue;
        const middle = star ? spec.slice(pre!.length, spec.length - post.length) : '';
        for (const t of targets) {
          const hit = this.jsFile(joinPath(cfg.baseUrl ?? cfg.dir, t.replace('*', middle)));
          if (hit) return hit;
        }
      }
      if (cfg.baseUrl !== undefined) {
        const hit = this.jsFile(joinPath(cfg.baseUrl, spec));
        if (hit) return hit;
      }
    }
    const pkg = this.npm.find((p) => spec === p.name || spec.startsWith(`${p.name}/`));
    if (!pkg) return undefined;
    const sub = spec.slice(pkg.name.length + 1);
    const tries = sub
      ? [joinPath(pkg.dir, sub), joinPath(pkg.dir, `src/${sub}`)]
      : [pkg.main && joinPath(pkg.dir, pkg.main),
         pkg.main && joinPath(pkg.dir, pkg.main.replace(/^(\.\/)?(dist|build|lib)\//, 'src/').replace(/\.d\.ts$/, '')),
         joinPath(pkg.dir, 'src/index'), joinPath(pkg.dir, 'index')];
    for (const t of tries) {
      const hit = this.jsFile(t || undefined);
      if (hit) return hit;
    }
    return undefined;
  }

  private pyFile(base: string | undefined): string | undefined {
    if (base === undefined) return undefined;
    return this.firstFile([`${base}.py`, joinPath(base, '__init__.py'), `${base}.pyi`]);
  }

  python(from: string, spec: string): string | undefined {
    const dots = /^\.*/.exec(spec)![0].length;
    const rest = spec.slice(dots).replace(/\./g, '/');
    if (dots) {
      let dir: string | undefined = dirOf(from);
      for (let i = 1; i < dots && dir !== undefined; i++) dir = dirOf(dir);
      return this.pyFile(rest ? joinPath(dir!, rest) : dir) ?? this.firstFile([joinPath(dir!, '__init__.py')]);
    }
    for (const root of [...this.pyRoots, dirOf(from)]) {
      const hit = this.pyFile(joinPath(root, rest));
      if (hit) return hit;
    }
    return undefined;
  }

  private go(spec: string): string[] {
    const mod = this.goMods.filter((m) => spec === m.module || spec.startsWith(`${m.module}/`))
      .sort((a, b) => b.module.length - a.module.length)[0];
    if (!mod) return [];
    const dir = joinPath(mod.dir, spec.slice(mod.module.length + 1))!;
    return (this.goDirs.get(dir) ?? []).filter((p) => !p.endsWith('_test.go'));
  }

  /** Directory under which a file's child modules live. */
  private rustModDir(file: string): string {
    const base = file.slice(file.lastIndexOf('/') + 1);
    return ['mod.rs', 'lib.rs', 'main.rs'].includes(base) ? dirOf(file) : file.replace(/\.rs$/, '');
  }

  private rustChild(file: string, name: string): string | undefined {
    const dir = this.rustModDir(file);
    return this.firstFile([joinPath(dir, `${name}.rs`), joinPath(dir, `${name}/mod.rs`)]);
  }

  private rustRoot(crateDir: string): string | undefined {
    return this.firstFile([joinPath(crateDir, 'src/lib.rs'), joinPath(crateDir, 'src/main.rs')]);
  }

  private rustParent(file: string): string | undefined {
    const base = file.slice(file.lastIndexOf('/') + 1);
    const dir = base === 'mod.rs' ? dirOf(dirOf(file)) : dirOf(file);
    return this.firstFile([joinPath(dir, 'mod.rs'), `${dir}.rs`, joinPath(dir, 'lib.rs'), joinPath(dir, 'main.rs')]);
  }

  /** `crate::a::b`, `super::x`, `self::y`, `sibling`, or another crate in the workspace. */
  rust(from: string, spec: string): string | undefined {
    const segs = spec.split('::').filter(Boolean);
    const head = segs[0];
    const crate = nearest(this.crates, from);
    let file: string | undefined;
    let i = 1;
    if (head === undefined) return undefined;
    if (head === 'crate') file = this.rustRoot(crate?.dir ?? '');
    else if (head === 'self') file = from;
    else if (head === 'super') {
      file = this.rustParent(from);
      while (segs[i] === 'super' && file) { file = this.rustParent(file); i++; }
    } else {
      const other = this.crates.find((c) => c.name === head);
      file = this.rustChild(from, head) ?? (other && this.rustRoot(other.dir));
      // 2018 edition: a bare path may also start at a module in the crate root.
      if (!file) { const root = this.rustRoot(crate?.dir ?? ''); file = root && this.rustChild(root, head); }
    }
    for (; file && i < segs.length; i++) file = this.rustChild(file, segs[i]!);
    return file;
  }
}

const one = (x: string | undefined) => (x === undefined ? [] : [x]);
