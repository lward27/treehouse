/** What semantic search needs from an embedding model. Transports live in src/embed. */

export interface Doc { title: string; text: string }

export interface Embedder {
  /** Model and size. Vectors are only comparable within one id. */
  id: string;
  dims: number;
  documents(docs: Doc[]): Promise<number[][]>;
  query(text: string): Promise<number[]>;
}

/** Models are trained with their own task prefixes; using the wrong ones costs accuracy. */
export function prompts(model: string): { document(d: Doc): string; query(q: string): string } {
  if (model.startsWith('embeddinggemma')) {
    return { document: (d) => `title: ${d.title} | text: ${d.text}`, query: (q) => `task: code retrieval | query: ${q}` };
  }
  if (model.startsWith('qwen3-embedding')) {
    return { document: (d) => `${d.title}\n${d.text}`, query: (q) => `Instruct: Given a description, retrieve the code that implements it\nQuery: ${q}` };
  }
  if (model.startsWith('nomic-embed')) {
    return { document: (d) => `search_document: ${d.title}\n${d.text}`, query: (q) => `search_query: ${q}` };
  }
  return { document: (d) => `${d.title}\n${d.text}`, query: (q) => q };
}

/**
 * Truncate to `dims` and store as int8 with the largest component at 127.
 * Only the direction matters: cosine similarity divides the scale out again.
 */
export function quantize(vector: number[], dims: number): Int8Array {
  if (vector.length < dims) throw new Error(`model returned ${vector.length} dimensions, ${dims} configured`);
  const out = new Int8Array(dims);
  let max = 0;
  for (let i = 0; i < dims; i++) max = Math.max(max, Math.abs(vector[i]!));
  if (max) for (let i = 0; i < dims; i++) out[i] = Math.round((vector[i]! / max) * 127);
  return out;
}

export function cosine(a: Int8Array, b: Int8Array): number {
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! * a[i]!;
    bb += b[i]! * b[i]!;
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}
