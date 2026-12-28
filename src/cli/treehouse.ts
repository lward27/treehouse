#!/usr/bin/env node
import { connect } from './config.ts';
import { sync } from './sync.ts';
import { serve } from './mcp.ts';

const USAGE = `usage:
  treehouse sync [dir]   index a repository (only changed files are parsed)
                         --force: replace a branch index built from commits you lack
  treehouse mcp [dir]    stdio MCP server for a coding agent
`;

const force = process.argv.includes('--force');
const [command, dir = process.cwd()] = process.argv.slice(2).filter((a) => a !== '--force');
if (command === 'sync') {
  const endpoint = await connect();
  try {
    const r = await sync(endpoint, dir, (l) => console.error(l), force);
    console.log(`${r.repo}@${r.ref} gen ${r.generation}: ${r.parsed} parsed, ${r.changedFiles} graph files changed, ${r.written} items written, ${r.deleted} deleted in ${(r.ms / 1000).toFixed(1)}s`);
  } finally {
    endpoint.close();
  }
  process.exit(0);
} else if (command === 'mcp') {
  await serve(dir);
} else {
  process.stderr.write(USAGE);
  process.exit(command ? 2 : 0);
}
