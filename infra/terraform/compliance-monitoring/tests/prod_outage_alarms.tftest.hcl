mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/synthetic" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/synthetic" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:us-east-2:123456789012:synthetic" }
  }

  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
}

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/synthetic" }
  }

  alias = "euw2"
  mock_data "aws_lbs" {
    defaults = { arns = [] }
  }
  mock_data "aws_instances" {
    defaults = { ids = [] }
  }
  mock_data "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:eu-west-2:123456789012:kortix-compliance-alerts" }
  }
}

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }

  alias = "use2"
  mock_data "aws_lbs" {
    defaults = { arns = [] }
  }
  mock_data "aws_instances" {
    defaults = { ids = [] }
  }
}

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }

  alias = "euc1"
  mock_data "aws_lbs" {
    defaults = { arns = [] }
  }
  mock_data "aws_lb" {
    defaults = { arn_suffix = "app/synthetic-alb/0123456789abcdef" }
  }
  mock_data "aws_secretsmanager_secret_version" {
    defaults = { secret_string = "https://example.test/synthetic-cloudwatch-webhook" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:eu-central-1:123456789012:synthetic" }
  }
  mock_data "aws_vpcs" {
    defaults = { ids = [] }
  }
}

run "prod_outage_alarms_page_and_resolve" {
  command = plan

  override_resource {
    target          = aws_sns_topic.euc1_prod_outage
    override_during = plan
    values          = { arn = "arn:aws:sns:eu-central-1:123456789012:kortix-prod-euc1-outage-alerts" }
  }
  override_resource {
    target          = aws_sns_topic.euc1_alerts
    override_during = plan
    values          = { arn = "arn:aws:sns:eu-central-1:123456789012:kortix-compliance-alerts" }
  }

  assert {
    condition = alltrue([
      for alarm in [
        aws_cloudwatch_metric_alarm.prod_api_latency_p95,
        aws_cloudwatch_metric_alarm.prod_api_5xx_rate,
        aws_cloudwatch_metric_alarm.prod_gateway_5xx_rate,
      ] :
      contains(alarm.alarm_actions, "arn:aws:sns:eu-central-1:123456789012:kortix-prod-euc1-outage-alerts") &&
      contains(alarm.ok_actions, "arn:aws:sns:eu-central-1:123456789012:kortix-prod-euc1-outage-alerts") &&
      contains(alarm.alarm_actions, "arn:aws:sns:eu-central-1:123456789012:kortix-compliance-alerts") &&
      alarm.treat_missing_data == "notBreaching" &&
      alarm.tags.Control == "DCF-86"
    ])
    error_message = "Every prod outage alarm opens a Better Stack incident, resolves it on OK, and keeps the compliance record."
  }

  assert {
    condition = (
      aws_sns_topic_subscription.euc1_prod_outage_betterstack.protocol == "https" &&
      aws_sns_topic_subscription.euc1_prod_outage_betterstack.endpoint == "https://example.test/synthetic-cloudwatch-webhook"
    )
    error_message = "The outage topic delivers to the Better Stack endpoint read from Secrets Manager."
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.prod_api_latency_p95.extended_statistic == "p95" &&
      aws_cloudwatch_metric_alarm.prod_api_latency_p95.period == 60 &&
      aws_cloudwatch_metric_alarm.prod_api_latency_p95.evaluation_periods == 3 &&
      aws_cloudwatch_metric_alarm.prod_api_latency_p95.datapoints_to_alarm == 3 &&
      aws_cloudwatch_metric_alarm.prod_api_latency_p95.threshold == 8
    )
    error_message = "The API latency alarm fires on a p95 above 8 s for 3 minutes in a row (12-15 incident: 24.6 s; normal 99th percentile: 3.06 s)."
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.prod_api_5xx_rate.threshold == 2 &&
      aws_cloudwatch_metric_alarm.prod_gateway_5xx_rate.threshold == 5 &&
      strcontains(aws_cloudwatch_log_metric_filter.prod_api_server_errors.pattern, "path!=\"/v1/p/*\"") &&
      strcontains(aws_cloudwatch_log_metric_filter.prod_api_server_errors.pattern, "status=5*") &&
      aws_cloudwatch_log_metric_filter.prod_api_server_errors.log_group_name == "/ecs/kortix-prod-euc1"
    )
    error_message = "The API 5xx rate counts the API's own /v1 routes without the sandbox proxy, and the gateway rate pages above 5 %."
  }

  assert {
    condition = (
      contains(aws_cloudwatch_metric_alarm.onboarding_chat_daily_limit.alarm_actions, "arn:aws:sns:eu-central-1:123456789012:kortix-prod-euc1-outage-alerts") &&
      length(aws_cloudwatch_metric_alarm.onboarding_chat_daily_limit.ok_actions) == 0 &&
      aws_cloudwatch_metric_alarm.onboarding_chat_daily_limit.threshold == 1 &&
      startswith(aws_cloudwatch_metric_alarm.onboarding_chat_daily_limit.alarm_name, "kortix-prod-euc1-") &&
      aws_cloudwatch_log_metric_filter.onboarding_chat_daily_limit.pattern == "\"[onboarding-chat] daily AI limit reached\""
    )
    error_message = "One line of the onboarding chat's daily limit opens a Better Stack incident that a person resolves."
  }
}
