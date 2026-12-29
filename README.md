# Treehouse

Shared codebase intelligence for coding agents. Treehouse parses a repository with tree-sitter
(TypeScript/JavaScript, Python, Rust, Go), keeps a code graph in DynamoDB, and serves it over MCP.
An agent on any machine asks for a skeleton, a definition, callers or blast radius instead of
reading files.

## Parts

| Path | What it is |
| --- | --- |
| `src/core` | Extraction, linking, queries, tool definitions. No AWS or transport code. |
| `src/store` | DynamoDB adapter |
| `src/lambda` | `ingest` and `query` handlers |
| `src/cli` | `treehouse sync` and `treehouse mcp` |
| `deploy/chart` | Local stack on Kubernetes |
| `deploy/compose.yaml` | The same stack on one machine with Docker |
| `infra/terraform` | `envs/local` (DynamoDB Local) and `envs/aws` |

## Run it

Install the client on each machine:

```sh
npm install && npm run build && npm link
```

**Against the cluster** (needs `kubectl` access to `lucas_engineering`): no configuration.
The client opens its own port-forward to the `treehouse` namespace and reads the token there.

**Against Docker on this machine:**

```sh
export TREEHOUSE_TOKEN=$(openssl rand -hex 32)
docker compose -f deploy/compose.yaml up --build -d
export TREEHOUSE_URL=http://127.0.0.1:8080
```

Then `treehouse sync path/to/repo`, and connect an agent: see [docs/agents.md](docs/agents.md).

## Tools

`repo_map`, `outline`, `find_symbol`, `get_source`, `trace`, `impact`, `status`. Each takes
`max_tokens` and returns a `cursor` when cut off.

`repo_map` expands folders down to `depth` (default 2) below `path`. Deeper folders are listed with
their file counts under the nearest expanded one, so nothing is left out without saying so.

## How versions work

- A clean checkout updates the shared index of its branch.
- Uncommitted work goes to a private ref, `branch~machine`, so it never overwrites the shared one.
- A clone that lacks the commit the shared index was built from also stays private.
  `treehouse sync --force` overrides this, for example after a rebase.

## Limits

- Without a type checker, some method calls are marked `candidate` or are missing.
- A file over 1 MB, generated code, `vendor`/`node_modules` and likely secret files are not indexed.
- Old refs and cached parse results are not yet expired.
- The AWS Terraform is validated but has never been applied.

## Develop

```sh
npm test && npm run typecheck
node scripts/eval.ts ../some-repo          # index in memory, report graph quality
./scripts/e2e.sh                           # end to end against a running stack
./scripts/deploy-local.sh                  # development deploy to the cluster
```

Releasing to the cluster through GitOps: [docs/release.md](docs/release.md).
