# Connecting agents

Every agent can run the local command `treehouse mcp`. It detects the repository and branch of the
directory it starts in, syncs changed files before answering, and forwards the call to the server.
It needs `npm link` (see the README). For Docker or AWS, set `TREEHOUSE_URL` and
`TREEHOUSE_TOKEN` in the agent's environment or in `~/.config/treehouse/config.json`.

## Claude Code

```sh
claude mcp add --scope user treehouse -- treehouse mcp
```

## Cursor (`~/.cursor/mcp.json` or `.cursor/mcp.json`)

```json
{ "mcpServers": { "treehouse": { "command": "treehouse", "args": ["mcp", "${workspaceFolder}"] } } }
```

## Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.treehouse]
command = "treehouse"
args = ["mcp"]
```

## Antigravity (`~/.gemini/config/mcp_config.json`)

```json
{ "mcpServers": { "treehouse": { "command": "treehouse", "args": ["mcp", "/path/to/repo"] } } }
```

## Custom agents and direct HTTP

Spawn `treehouse mcp <dir>` over stdio, or point an MCP HTTP client at `<url>/mcp` with
`Authorization: Bearer <token>`. A direct connection reads what has been synced and does not
see local edits; pass `repo` and `ref` when several repositories are indexed.

Only the stdio command has been exercised with an MCP client. The Cursor, Codex and Antigravity
entries follow their documentation and have not been tried in those products.

## AWS config file

```json
{ "mcpUrl": "https://....lambda-url.us-east-1.on.aws/", "ingestUrl": "https://....lambda-url.us-east-1.on.aws/", "token": "..." }
```
