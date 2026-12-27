mock_provider "aws" {
  override_during = plan
  mock_data "aws_sns_topic" { defaults = { arn = "arn:aws:sns:eu-central-1:123456789012:test" } }
  mock_data "aws_availability_zones" { defaults = { names = ["eu-central-1a", "eu-central-1b"] } }
  mock_data "aws_iam_policy_document" { defaults = { json = "{}" } }
}
mock_provider "cloudflare" {}

run "dev_api_only" {
  command = plan
  assert {
    condition     = module.api.listener_ssl_policy == "ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09"
    error_message = "Only the dev EU API opts into the candidate."
  }
  assert {
    condition     = module.gateway.listener_ssl_policy == "ELBSecurityPolicy-TLS13-1-2-2021-06"
    error_message = "The colocated gateway must retain the classical policy."
  }
}

run "dev_api_rollback" {
  command = plan
  variables {
    api_listener_ssl_policy = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  }
  assert {
    condition     = module.api.listener_ssl_policy == "ELBSecurityPolicy-TLS13-1-2-2021-06" && module.gateway.listener_ssl_policy == "ELBSecurityPolicy-TLS13-1-2-2021-06"
    error_message = "Rollback restores the API without changing the gateway."
  }
}
