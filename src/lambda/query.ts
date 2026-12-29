import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { runTool, TOOLS } from '../core/tools.ts';
import { embedderFromEnv } from '../embed/ollama.ts';
import { authorized, bodyText, json, store, type UrlEvent, type UrlResult } from './http.ts';

const db = store();
const embedder = embedderFromEnv();

const mcp = createMcpHandler(() => {
  const server = new McpServer({ name: 'treehouse', version: '0.1.0' });
  for (const tool of TOOLS) {
    server.registerTool(tool.name, { description: tool.description, inputSchema: z.object(tool.shape), annotations: { readOnlyHint: true } },
      async (args: unknown) => {
        const { text, isError } = await runTool(db, tool.name, args, { embedder });
        return { content: [{ type: 'text' as const, text }], isError };
      });
  }
  return server;
}, { legacy: 'stateless' });

export async function handler(event: UrlEvent): Promise<UrlResult> {
  if (!authorized(event)) return json(401, { error: 'unauthorized' });
  const method = event.requestContext?.http?.method ?? 'POST';
  const request = new Request(`https://treehouse.local${event.rawPath ?? '/mcp'}`, {
    method,
    headers: event.headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : bodyText(event),
  });
  const response = await mcp.fetch(request);
  return { statusCode: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
}
