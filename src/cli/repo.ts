/** What a machine knows about its checkout: identity, ref and file contents. No parsing. */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { MAX_FILE_BYTES, sha256, type ManifestEntry } from '../core/indexer.ts';
import { langOf } from '../core/lang.ts';
import { configPath } from './config.ts';

export interface Checkout { root: string; repo: string; ref: string; commit?: string }

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
const tryGit = (cwd: string, args: string[]) => { try { return git(cwd, args).trim(); } catch { return undefined; } };

/** `git@github.com:o/r.git` and `https://github.com/o/r` are the same repository. */
export function repoName(remote: string): string {
  return remote.replace(/^[a-z+]+:\/\//, '').replace(/^[^@/]+@/, '').replace(/^([^/:]+):(?!\d)/, '$1/').replace(/\.git\/?$/, '').replace(/\/$/, '');
}

/** Chosen once and remembered: hostnames change with the network. */
export function machineName(): string {
  const file = join(dirname(configPath()), 'machine');
  try { return readFileSync(file, 'utf8').trim(); } catch { /* first run */ }
  const name = `${hostname().split('.')[0]!.replace(/[^A-Za-z0-9-]/g, '-')}-${randomBytes(2).toString('hex')}`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${name}\n`);
  return name;
}

export const privateRef = (branch: string) => `${branch}~${machineName()}`;

/**
 * Whether this checkout may replace the shared branch index: it must contain the commit
 * that index was built from, or an older clone would roll everyone back.
 */
export function canAdvance(co: Checkout, indexedCommit: string | undefined): boolean {
  if (!indexedCommit || !co.commit || indexedCommit === co.commit) return true;
  return tryGit(co.root, ['merge-base', '--is-ancestor', indexedCommit, co.commit]) !== undefined;
}

const SKIP = /(^|\/)(node_modules|vendor|dist|build|target|out|\.next|__pycache__|\.venv|venv|third_party)\/|\.min\.[a-z]+$|\.generated\.|_pb2(_grpc)?\.py$|\.pb\.go$/;
const SECRET = /(^|\/)(\.env[^/]*|[^/]*(secret|credential)s?\.(json|toml|ya?ml)|[^/]*\.(pem|key|p12))$/i;

export function checkout(dir: string): Checkout {
  const root = tryGit(dir, ['rev-parse', '--show-toplevel']);
  if (!root) throw new Error(`${dir} is not inside a git repository`);
  const remote = tryGit(root, ['remote', 'get-url', 'origin']);
  const branch = tryGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']) || `detached-${tryGit(root, ['rev-parse', '--short', 'HEAD'])}`;
  const dirty = !!tryGit(root, ['status', '--porcelain', '--untracked-files=all']);
  return {
    root,
    repo: remote ? repoName(remote) : `local/${basename(root)}`,
    // Uncommitted work goes to a private ref so it never overwrites the shared branch.
    ref: dirty ? privateRef(branch) : branch,
    commit: tryGit(root, ['rev-parse', 'HEAD']),
  };
}

export function scan(root: string): { files: ManifestEntry[]; read(path: string): string } {
  const listed = git(root, ['ls-files', '-co', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  const files: ManifestEntry[] = [];
  const contents = new Map<string, string>();
  for (const path of new Set(listed)) {
    if (!langOf(path) || SKIP.test(path) || SECRET.test(path) || /[#\n]/.test(path)) continue;
    let text: string;
    try {
      const stat = lstatSync(join(root, path));
      // Symlinks could point outside the repository.
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      text = readFileSync(join(root, path), 'utf8');
    } catch { continue; }
    if (text.includes('\0')) continue;
    files.push({ path, hash: sha256(text) });
    contents.set(path, text);
  }
  return { files, read: (p) => contents.get(p)! };
}
