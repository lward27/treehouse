/** Keyword search over symbol text: BM25, with identifiers split so "retry count" finds `maxRetryCount`. */

const STOP = new Set(('a an and are as at be by do does for from how if in into is it its of on or that the then this to '
  + 'where which with what when').split(' '));

/** Each identifier yields itself and its parts. */
export function tokens(text: string): string[] {
  const out: string[] = [];
  for (const [word] of text.matchAll(/[A-Za-z0-9_]+/g)) {
    const parts = word.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .toLowerCase().split(/[_ ]+/).filter(Boolean);
    if (parts.length > 1) parts.push(parts.join(''));
    for (const p of parts) if (p.length > 1 && p.length <= 40 && !STOP.has(p)) out.push(stem(p));
  }
  return out;
}

/** Only plurals and -ing/-ed: enough to match "retries" with `retry` without a stemming library. */
function stem(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

export type Terms = Record<string, number>;

/** Term counts for one symbol. The title counts three times: a name says more than a mention. */
export function termCounts(title: string, text: string): Terms {
  const counts: Terms = Object.create(null);
  for (const t of tokens(title)) counts[t] = (counts[t] ?? 0) + 3;
  for (const t of tokens(text)) counts[t] = (counts[t] ?? 0) + 1;
  return counts;
}

export function bm25(docs: { id: string; terms: Terms }[], query: string): { id: string; score: number }[] {
  const lengths = docs.map((d) => Object.values(d.terms).reduce((a, b) => a + b, 0));
  const average = lengths.reduce((a, b) => a + b, 0) / (docs.length || 1) || 1;
  const scores = new Array<number>(docs.length).fill(0);
  for (const term of new Set(tokens(query))) {
    const having: number[] = [];
    docs.forEach((d, i) => { if (Object.hasOwn(d.terms, term)) having.push(i); });
    const idf = Math.log(1 + (docs.length - having.length + 0.5) / (having.length + 0.5));
    for (const i of having) {
      const tf = docs[i]!.terms[term]!;
      scores[i]! += idf * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (lengths[i]! / average)));
    }
  }
  return docs.map((d, i) => ({ id: d.id, score: scores[i]! })).filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

/** Reciprocal rank fusion: combines rankings whose scores are not comparable. */
export function fuse(rankings: { ids: string[]; weight: number }[]): string[] {
  const scores = new Map<string, number>();
  for (const { ids, weight } of rankings) ids.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + weight / (10 + rank)));
  return [...scores].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([id]) => id);
}
