import type { Lang } from './types.ts';

const EXT: Record<string, Lang> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  py: 'python', pyi: 'python', rs: 'rust', go: 'go',
};

const CONFIG = /(^|\/)(tsconfig[^/]*\.json|jsconfig\.json|package\.json|go\.mod|Cargo\.toml|pyproject\.toml)$/;

export function langOf(path: string): Lang | undefined {
  if (CONFIG.test(path)) return 'config';
  return EXT[path.slice(path.lastIndexOf('.') + 1)];
}

export const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** Join and normalise a POSIX-style relative path. Returns undefined if it escapes the root. */
export function joinPath(base: string, rel: string): string | undefined {
  const out = base ? base.split('/') : [];
  for (const part of rel.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') { if (!out.length) return undefined; out.pop(); } else out.push(part);
  }
  return out.join('/');
}

export const isTestPath = (p: string): boolean =>
  /(^|\/)(tests?|__tests__|spec)\//.test(p) || /(\.|_)(test|spec)\.[a-z]+$/.test(p) || /(^|\/)test_[^/]+\.py$/.test(p);
