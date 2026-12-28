# Releasing to a cluster through GitOps

A release is a reviewed change in the repository that the cluster's GitOps controller watches.

1. Build three images from one commit of this repository, for linux/amd64, with the targets
   `query`, `ingest` and `terraform` of the `Dockerfile`. Tag them `git-<sha>` and push them to
   the cluster's registry. The images contain no secrets or private data.
2. Copy `deploy/chart` into the GitOps repository and set the three `images.*` values to
   `...@sha256:<digest>`.
3. Register it as an application with destination namespace `treehouse`, disabled until approved.
4. Create the token in the cluster, once, outside Git:

```sh
kubectl -n treehouse create secret generic treehouse-token --from-literal=token="$(openssl rand -hex 32)"
```

The development deploy (`scripts/deploy-local.sh`) uses the same chart with `dev=true`. Do not run
it once the GitOps controller manages the namespace.

## Moving a development deploy to GitOps

If the namespace already holds a development deploy, delete its `query` and `ingest` Deployments
before the first manual sync. Their mounted code could otherwise override the release images. The
data volumes are kept.

```sh
kubectl -n treehouse delete deployment query ingest
```
