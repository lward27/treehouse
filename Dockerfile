# Targets: query, ingest, terraform. Build one explicit commit, e.g.
#   docker build --platform linux/amd64 --target query -t <registry>/treehouse-query:git-<sha> .
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts=false
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

FROM public.ecr.aws/lambda/nodejs:24@sha256:7614fb6a59bdd56e29b23f0fc05cf6a260e5553f7359ca38961e267d8aa01525 AS query
COPY --from=build /app/dist/lambda/query/ ${LAMBDA_TASK_ROOT}/
CMD ["index.handler"]

FROM public.ecr.aws/lambda/nodejs:24@sha256:7614fb6a59bdd56e29b23f0fc05cf6a260e5553f7359ca38961e267d8aa01525 AS ingest
COPY --from=build /app/dist/lambda/ingest/ ${LAMBDA_TASK_ROOT}/
CMD ["index.handler"]

# Creates the table. The provider is downloaded here so the job needs no internet access.
FROM hashicorp/terraform:1.14@sha256:1d10ec4073f4ddbdf34a28540a3b9250852ab500cb1c53f68c8bd17d82f474d8 AS terraform
COPY infra/terraform/modules/table /tf/modules/table
COPY infra/terraform/envs/local /tf/envs/local
RUN terraform -chdir=/tf/envs/local init -input=false
USER 1000
ENTRYPOINT ["/bin/sh", "-ec", "cp -R /tf/. /work/ && cd /work/envs/local && terraform apply -input=false -no-color -auto-approve -state=/state/terraform.tfstate"]
