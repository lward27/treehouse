import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Config {
  /** Base URL with /ingest and /mcp. Set for AWS; omit to use a cluster port-forward. */
  url?: string;
  ingestUrl?: string;
  mcpUrl?: string;
  token?: string;
  kube?: { context: string; namespace: string; service: string };
}

export const configPath = () => process.env.TREEHOUSE_CONFIG ?? join(homedir(), '.config/treehouse/config.json');

export function loadConfig(): Config {
  let file: Config = {};
  try { file = JSON.parse(readFileSync(configPath(), 'utf8')); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return {
    ...file,
    url: process.env.TREEHOUSE_URL ?? file.url,
    token: process.env.TREEHOUSE_TOKEN ?? file.token,
  };
}

export interface Endpoint { ingest: string; mcp: string; token: string; close(): void }

/** Reach the server, starting a kubectl port-forward when no URL is configured. */
export async function connect(config = loadConfig()): Promise<Endpoint> {
  const kube = config.kube ?? { context: 'lucas_engineering', namespace: 'treehouse', service: 'gateway' };
  const kubectl = ['--context', kube.context, '-n', kube.namespace];
  const token = config.token ?? Buffer.from(
    execFileSync('kubectl', [...kubectl, 'get', 'secret', 'treehouse-token', '-o', 'jsonpath={.data.token}'], { encoding: 'utf8' }),
    'base64',
  ).toString('utf8');
  if (config.url || (config.ingestUrl && config.mcpUrl)) {
    const base = config.url?.replace(/\/$/, '');
    return { ingest: config.ingestUrl ?? `${base}/ingest`, mcp: config.mcpUrl ?? `${base}/mcp`, token, close() {} };
  }
  const { child, port } = await portForward([...kubectl, 'port-forward', `svc/${kube.service}`, ':8080']);
  const base = `http://127.0.0.1:${port}`;
  return { ingest: `${base}/ingest`, mcp: `${base}/mcp`, token, close: () => { child.kill(); } };
}

function portForward(args: string[]): Promise<{ child: ChildProcess; port: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn('kubectl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`port-forward timed out: ${err}`)); }, 20_000);
    child.stdout!.on('data', (d) => {
      const m = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(String(d));
      if (m) { clearTimeout(timer); resolve({ child, port: Number(m[1]) }); }
    });
    child.stderr!.on('data', (d) => { err += String(d); });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`port-forward exited (${code}): ${err}`)); });
    process.on('exit', () => child.kill());
  });
}
