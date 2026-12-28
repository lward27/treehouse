/** Values larger than one item are gzipped and split into numbered chunks. */
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Item, Store } from './store.ts';

const CHUNK = 300_000;

export function chunk(pk: string, prefix: string, text: string): Item[] {
  const gz = gzipSync(text);
  const n = Math.max(1, Math.ceil(gz.length / CHUNK));
  return Array.from({ length: n }, (_, i) => ({ PK: pk, SK: `${prefix}#${i}`, n, data: gz.subarray(i * CHUNK, (i + 1) * CHUNK) }));
}

/** Read many chunked values at once. Entries that are absent or incomplete map to undefined. */
export async function readChunked(store: Store, keys: { PK: string; prefix: string }[]): Promise<(string | undefined)[]> {
  const firsts = await store.getMany(keys.map((k) => ({ PK: k.PK, SK: `${k.prefix}#0` })));
  const id = (pk: string, sk: string) => `${pk}\0${sk}`;
  const have = new Map(firsts.map((i) => [id(i.PK, i.SK), i]));
  const rest = keys.flatMap((k) => {
    const n = (have.get(id(k.PK, `${k.prefix}#0`))?.n as number | undefined) ?? 1;
    return Array.from({ length: n - 1 }, (_, i) => ({ PK: k.PK, SK: `${k.prefix}#${i + 1}` }));
  });
  for (const i of rest.length ? await store.getMany(rest) : []) have.set(id(i.PK, i.SK), i);
  return keys.map((k) => {
    const first = have.get(id(k.PK, `${k.prefix}#0`));
    if (!first) return undefined;
    const parts = Array.from({ length: first.n as number }, (_, i) => have.get(id(k.PK, `${k.prefix}#${i}`))?.data as Uint8Array | undefined);
    if (parts.some((p) => !p)) return undefined;
    return gunzipSync(Buffer.concat(parts as Uint8Array[])).toString('utf8');
  });
}

export const readOne = async (store: Store, pk: string, prefix: string) => (await readChunked(store, [{ PK: pk, prefix }]))[0];
