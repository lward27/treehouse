# DynamoDB Local inside the cluster. Never talks to AWS: endpoint and credentials are fixed.
terraform {
  required_version = ">= 1.13"
  required_providers {
    aws = {
      source = "hashicorp/aws"
      # 6.x waits for a warm-throughput field that DynamoDB Local never returns.
      version = "= 5.75.0"
    }
  }
}

variable "endpoint" {
  type    = string
  default = "http://dynamodb:8000"
}

provider "aws" {
  region                      = "us-east-1"
  access_key                  = "local"
  secret_key                  = "local"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true
  endpoints {
    dynamodb = var.endpoint
  }
}

module "table" {
  source                 = "../../modules/table"
  name                   = "treehouse"
  point_in_time_recovery = false
  deletion_protection    = false
}
