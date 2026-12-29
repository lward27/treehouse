#!/usr/bin/env bash
# End to end over real MCP: two "machines" share one index through the running stack.
# Needs TREEHOUSE_URL and TREEHOUSE_TOKEN (Compose), or cluster access for a port-forward.
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build >/dev/null

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export GIT_AUTHOR_NAME=e2e GIT_AUTHOR_EMAIL=e2e@example.invalid GIT_COMMITTER_NAME=e2e GIT_COMMITTER_EMAIL=e2e@example.invalid
remote="https://example.invalid/e2e/$(date +%s).git"

# Machine A: one repository holding all four languages.
mkdir "$work/a"
cp -R test/fixtures/. "$work/a/"
git -C "$work/a" init -q -b main
git -C "$work/a" remote add origin "$remote"
git -C "$work/a" add -A
git -C "$work/a" commit -qm initial
node dist/cli/treehouse.js sync "$work/a"

# "Elsewhere" below is a directory with no checkout at all, so it can only read what A shared.
export TREEHOUSE_CONFIG="$work/config/config.json"

expect() { # dir tool args text
  local out
  out=$(node scripts/mcp-call.mjs "$1" "$2" "$3" 2>&1)
  if grep -qF -- "$4" <<<"$out"; then echo "ok   $2 $3"; else echo "FAIL $2 $3: expected '$4'"; echo "$out"; exit 1; fi
}
repo="example.invalid/e2e/${remote##*/}"
repo=${repo%.git}
q() { printf '{"repo":"%s","ref":"main",%s}' "$repo" "$1"; }

expect "$work" trace "$(q '"target":"createSession","direction":"callers"')" LoginController.login
expect "$work" trace "$(q '"target":"Database.fetch_user","direction":"callers"')" UserService.load
expect "$work" trace "$(q '"target":"rust/src/store/mod.rs#helper","direction":"callers"')" 'rust/src/lib.rs#run'
expect "$work" trace "$(q '"target":"go/store/validate.go#validate","direction":"callers"')" Store.Save
expect "$work" find_symbol "$(q '"query":"session store"')" SessionStore
expect "$work" get_source "$(q '"symbols":["make_service"]')" 'return UserService(db.Database())'
expect "$work" outline "$(q '"path":"go/store/store.go"')" 'func NewStore() *Store'
expect "$work" repo_map "$(q '"depth":4')" 'rust/src/store/'
expect "$work" impact "$(q '"paths":["ts/src/auth/session.ts"]')" 'ts/src/api/login.ts'
# Keyword ranking alone must find this; with a model configured, meaning is ranked in as well.
expect "$work" search_code "$(q '"query":"create a session for a user"')" 'createSession'

# An uncommitted edit on A is re-parsed alone and stays private to A.
printf '\nexport function revokeSession(id: string) {}\n' >>"$work/a/ts/src/auth/session.ts"
expect "$work/a" find_symbol '{"query":"revokeSession"}' 'revokeSession  L'
expect "$work" find_symbol "$(q '"query":"revokeSession"')" 'no symbol matches'

# Machine B, a clone behind A, must not roll the shared branch back.
git -C "$work/a" checkout -q -- .
git clone -q "$work/a" "$work/b"
git -C "$work/b" remote set-url origin "$remote"
printf '\nexport function newerOnA() {}\n' >>"$work/a/ts/src/auth/session.ts"
git -C "$work/a" commit -qam newer
node dist/cli/treehouse.js sync "$work/a"
node dist/cli/treehouse.js sync "$work/b"
expect "$work" find_symbol "$(q '"query":"newerOnA"')" 'newerOnA  L'
echo "all checks passed"
