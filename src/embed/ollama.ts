import { prompts, type Embedder } from '../core/embed.ts';

const BATCH = 8;

/** Any server that speaks Ollama's /api/embed. */
export function ollamaEmbedder(url: string, model: string, dims: number): Embedder {
  const p = prompts(model);
  const call = async (input: string[]): Promise<number[][]> => {
    const res = await fetch(new URL('/api/embed', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input, truncate: true }),
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if (!res.ok) throw new Error(`embedding failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    return ((await res.json()) as { embeddings: number[][] }).embeddings;
  };
  return {
    id: `${model}@${dims}`,
    dims,
    async documents(docs) {
      const out: number[][] = [];
      for (let i = 0; i < docs.length; i += BATCH) out.push(...await call(docs.slice(i, i + BATCH).map(p.document)));
      return out;
    },
    async query(text) { return (await call([p.query(text)]))[0]!; },
  };
}

/** Semantic search is off unless a server and model are configured. */
export function embedderFromEnv(env: Record<string, string | undefined> = process.env): Embedder | undefined {
  const { TREEHOUSE_EMBED_URL: url, TREEHOUSE_EMBED_MODEL: model, TREEHOUSE_EMBED_DIMS: dims } = env;
  if (!url || !model) return undefined;
  const n = Number(dims);
  if (!Number.isInteger(n) || n < 32 || n > 4096) throw new Error('TREEHOUSE_EMBED_DIMS must be a whole number from 32 to 4096');
  return ollamaEmbedder(url, model, n);
}
