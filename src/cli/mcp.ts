/** Local stdio MCP server: keeps the index fresh and forwards tool calls. */
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { TOOLS } from '../core/tools.ts';
import { connect, type Endpoint } from './config.ts';
import { checkout, scan } from './repo.ts';
import { indexSearch, sync } from './sync.ts';

export async function serve(dir: string) {
  let endpoint: Endpoint | undefined;
  let client: Client | undefined;
  let synced = '';
  let syncedRef = '';

  const reset = async () => {
    await client?.close().catch(() => {});
    endpoint?.close();
    client = endpoint = undefined;
  };

  const open = async () => {
    endpoint ??= await connect();
    if (!client) {
      client = new Client({ name: 'treehouse-proxy', version: '0.1.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.mcp), {
        requestInit: { headers: { authorization: `Bearer ${endpoint.token}` } },
      }));
    }
    return { endpoint, client };
  };

  /** Sync only when something changed since the last sync from this process. */
  const freshen = async (): Promise<{ repo?: string; ref?: string; note?: string }> => {
    let co;
    try { co = checkout(dir); } catch { return {}; }
    const fingerprint = JSON.stringify([co.repo, co.ref, scan(co.root).files]);
    if (fingerprint !== synced) {
      try {
        const { endpoint } = await open();
        const done = await sync(endpoint, dir);
        syncedRef = done.ref;
        synced = fingerprint;
        // In the background: a tool call must not wait for a search it may not make.
        void indexSearch(endpoint, done).catch((err: Error) => console.error(`search index not finished: ${err.message}`));
      } catch (err) {
        return { repo: co.repo, ref: co.ref, note: `warning: could not sync local changes: ${(err as Error).message}` };
      }
    }
    return { repo: co.repo, ref: syncedRef };
  };

  let queue: Promise<unknown> = Promise.resolve();
  const forward = async (name: string, args: Record<string, unknown>) => {
    const here = await (queue = queue.catch(() => {}).then(freshen)) as Awaited<ReturnType<typeof freshen>>;
    const filled = { ...args };
    if (!filled.repo && here.repo && name !== 'status') { filled.repo = here.repo; filled.ref ??= here.ref; }
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await (await open()).client.callTool({ name, arguments: filled });
        const content = result.content as { type: 'text'; text: string }[];
        if (here.note) content.unshift({ type: 'text', text: here.note });
        return { content, isError: result.isError };
      } catch (err) {
        await reset(); // The pod or the port-forward may have been replaced.
        if (attempt) return { content: [{ type: 'text' as const, text: `treehouse unreachable: ${(err as Error).message}` }], isError: true };
      }
    }
  };

  serveStdio(() => {
    const server = new McpServer({ name: 'treehouse', version: '0.1.0' }, {
      instructions: 'Shared code index of this repository. Prefer repo_map, outline, find_symbol, search_code, get_source, trace and impact over grepping and reading whole files.',
    });
    for (const tool of TOOLS) {
      server.registerTool(tool.name, { description: tool.description, inputSchema: z.object(tool.shape), annotations: { readOnlyHint: true } },
        async (args: unknown) => forward(tool.name, args as Record<string, unknown>));
    }
    return server;
  });
  process.stdin.on('end', () => { void reset().then(() => process.exit(0)); });
}
