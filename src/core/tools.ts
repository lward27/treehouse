/** The MCP tool surface, independent of any transport. */
import { z } from 'zod';
import type { Store } from './store.ts';
import * as q from './query.ts';
import { searchCode } from './semantic.ts';
import type { Embedder } from './embed.ts';

const common = {
  repo: z.string().optional().describe('Repository; omit for the current one'),
  ref: z.string().optional().describe('Branch; omit for the current one'),
  max_tokens: z.number().int().optional().describe('Output budget, default 2000'),
  cursor: z.number().int().optional().describe('Continue a cut-off result'),
};

export interface ToolSpec {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  run(store: Store, args: any, context: ToolContext): Promise<string>;
}

export interface ToolContext { embedder?: Embedder }

const viewTool = (
  name: string, description: string, shape: z.ZodRawShape,
  body: (store: Store, view: Awaited<ReturnType<typeof q.openView>>, args: any, context: ToolContext) => Promise<string[]>,
): ToolSpec => ({
  name, description, shape: { ...shape, ...common },
  async run(store, args, context) {
    const view = await q.openView(store, args);
    return q.paginate(view.header, await body(store, view, args, context), args.max_tokens, args.cursor);
  },
});

export const TOOLS: ToolSpec[] = [
  viewTool('repo_map', 'Start here: directories with their most-used symbols. Folders below `depth` (default 2) are named, not expanded.',
    { path: z.string().optional(), depth: z.number().int().min(1).max(6).optional() },
    (s, v, a) => q.repoMap(s, v, a.path, a.depth)),
  viewTool('outline', 'Signatures and line numbers of a file or directory, without bodies. Use instead of reading files.',
    { path: z.string() },
    (s, v, a) => q.outline(s, v, a.path)),
  viewTool('find_symbol', 'Find definitions by name, prefix or words ("user session"). Returns ids and signatures.',
    { query: z.string(), kind: z.string().optional(), lang: z.string().optional(), path: z.string().optional() },
    (s, v, a) => q.findSymbolLines(s, v, a.query, a)),
  viewTool('search_code', 'Find code by what it does ("where are retries backed off") when you do not know its name. Returns ids for get_source, trace and impact.',
    { query: z.string().max(1000), lang: z.string().optional(), path: z.string().optional(), limit: z.number().int().min(1).max(30).optional() },
    async (s, v, a, c) => {
      if (!c.embedder) throw new q.QueryError('semantic search is not enabled on this server; use find_symbol');
      return searchCode(s, c.embedder, v, a.query, a);
    }),
  viewTool('get_source', 'Source of exactly the named symbols (ids from other tools, up to 20).',
    { symbols: z.array(z.string()).min(1).max(20) },
    (s, v, a) => q.source(s, v, a.symbols)),
  viewTool('trace', 'Callers or callees of a symbol, or imports/importers of a file. "candidate" edges are name matches only.',
    { target: z.string(), direction: z.enum(['callers', 'callees', 'imports', 'importers']), depth: z.number().int().min(1).max(3).optional() },
    (s, v, a) => q.trace(s, v, a.target, a.direction, a.depth)),
  viewTool('impact', 'Blast radius: what depends on these symbols, files or unified diff, and which tests reach them.',
    { symbols: z.array(z.string()).optional(), paths: z.array(z.string()).optional(), diff: z.string().optional(), depth: z.number().int().min(1).max(3).optional() },
    (s, v, a) => q.impact(s, v, a)),
  {
    name: 'status', description: 'Indexed repositories, refs, last sync and file counts.',
    shape: { ...common },
    async run(store, args) {
      const [head, ...rest] = await q.status(store, args);
      return q.paginate(head!, rest, args.max_tokens, args.cursor);
    },
  },
];

export async function runTool(
  store: Store, name: string, args: unknown, context: ToolContext = {},
): Promise<{ text: string; isError?: boolean }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { text: `unknown tool ${name}`, isError: true };
  try {
    return { text: await tool.run(store, z.object(tool.shape).parse(args ?? {}), context) };
  } catch (err) {
    if (err instanceof q.QueryError || err instanceof z.ZodError) return { text: err.message, isError: true };
    throw err;
  }
}
