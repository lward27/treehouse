# Production. Not applied yet: run `npm run build` first, then supply TF_VAR_token.
terraform {
  required_version = ">= 1.13"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.28"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }
  # Configure a remote backend before real use: the state holds the token.
}

variable "region" {
  type    = string
  default = "us-east-1"
}
variable "name" {
  type    = string
  default = "treehouse"
}
variable "token" {
  type        = string
  sensitive   = true
  description = "Bearer token clients must send, e.g. `openssl rand -hex 32`."
  validation {
    condition     = length(var.token) >= 32
    error_message = "Use at least 32 characters."
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { project = var.name }
  }
}

module "table" {
  source = "../../modules/table"
  name   = var.name
}

locals {
  dist        = "${path.module}/../../../../dist/lambda"
  environment = { TREEHOUSE_TABLE = module.table.name, TREEHOUSE_TOKEN = var.token }
  read        = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"]
}

module "query" {
  source        = "../../modules/function"
  name          = "${var.name}-query"
  source_dir    = "${local.dist}/query"
  memory_mb     = 1024
  timeout_s     = 30
  table_arn     = module.table.arn
  table_actions = local.read
  environment   = local.environment
}

module "ingest" {
  source        = "../../modules/function"
  name          = "${var.name}-ingest"
  source_dir    = "${local.dist}/ingest"
  memory_mb     = 2048
  timeout_s     = 900
  table_arn     = module.table.arn
  table_actions = concat(local.read, ["dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem"])
  environment   = local.environment
}

# Put these in ~/.config/treehouse/config.json as mcpUrl and ingestUrl.
output "mcp_url" { value = module.query.url }
output "ingest_url" { value = module.ingest.url }
