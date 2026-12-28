#!/usr/bin/env bash
# Development deploy into the `treehouse` namespace without a registry. Touches nothing outside it.
# Releases go through GitOps instead: see docs/release.md.
set -euo pipefail
cd "$(dirname "$0")/.."

CONTEXT=${KUBE_CONTEXT:-lucas_engineering}
k() { kubectl --context "$CONTEXT" --namespace treehouse "$@"; }
apply_cm() { k create configmap "$@" --dry-run=client -o yaml | k apply --server-side --force-conflicts -f -; }

npm run build
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if ! k get secret treehouse-token >/dev/null 2>&1; then
  openssl rand -hex 32 | tr -d '\n' >"$work/token"
  k create secret generic treehouse-token --from-file=token="$work/token"
fi

apply_cm terraform-src --from-file=env.tf=infra/terraform/envs/local/main.tf --from-file=table.tf=infra/terraform/modules/table/main.tf
for fn in query ingest; do
  COPYFILE_DISABLE=1 tar -C "dist/lambda/$fn" -czf "$work/code.tar.gz" .
  apply_cm "$fn-code" --from-file=code.tar.gz="$work/code.tar.gz"
done

k delete job terraform-apply --ignore-not-found --wait
helm template treehouse deploy/chart --set dev=true | k apply --server-side --force-conflicts -f -
k rollout restart deployment/query deployment/ingest
for d in dynamodb query ingest gateway; do k rollout status "deployment/$d" --timeout=240s; done
k wait --for=condition=complete job/terraform-apply --timeout=400s || { k logs job/terraform-apply --tail=40; exit 1; }
