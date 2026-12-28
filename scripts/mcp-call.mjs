// Call one tool through the local stdio server, as a coding agent would.
// usage: node scripts/mcp-call.mjs <repo-dir> [tool] ['{"json":"args"}']
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { resolve } from 'node:path';

const [dir = '.', tool, args = '{}'] = process.argv.slice(2);
const client = new Client({ name: 'mcp-call', version: '0.1.0' });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: [resolve(import.meta.dirname, '../dist/cli/treehouse.js'), 'mcp', resolve(dir)], stderr: 'inherit', env: { ...process.env },
}));
if (!tool) console.log((await client.listTools()).tools.map((t) => `${t.name}: ${t.description}`).join('\n'));
else {
  const started = Date.now();
  const r = await client.callTool({ name: tool, arguments: JSON.parse(args) }, { timeout: 600_000 });
  console.log(r.content.map((c) => c.text).join('\n'));
  console.error(`[${r.isError ? 'error' : 'ok'} in ${Date.now() - started} ms]`);
}
await client.close();
