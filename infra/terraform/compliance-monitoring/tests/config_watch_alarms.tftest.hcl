# The config watch alarms (config-watch-alarms.tf): every alarm exists, has the
# one name prefix, and has no action that could reach a person. AWS reads are
# mocked with synthetic values.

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
  mock_data "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:eu-central-1:123456789012:cluster/synthetic" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:eu-central-1:123456789012:synthetic" }
  }
  mock_data "aws_vpcs" {
    defaults = { ids = [] }
  }
}

run "config_watch_alarms_notify_nobody" {
  command = plan

  assert {
    condition = toset(concat(
      [
        aws_cloudwatch_metric_alarm.config_watch_api_cpu.alarm_name,
        aws_cloudwatch_metric_alarm.config_watch_git_reads.alarm_name,
      ],
      [for alarm in aws_cloudwatch_metric_alarm.config_watch_5xx_rate : alarm.alarm_name],
      [for alarm in aws_cloudwatch_metric_alarm.config_watch_latency : alarm.alarm_name],
      [for alarm in aws_cloudwatch_metric_alarm.config_watch_error_lines : alarm.alarm_name],
      )) == toset([
      "kortix-prod-euc1-config-watch-api-cpu-high",
      "kortix-prod-euc1-config-watch-git-reads",
      "kortix-prod-euc1-config-watch-config-5xx-rate",
      "kortix-prod-euc1-config-watch-config-latency-p95",
      "kortix-prod-euc1-config-watch-config-latency-p99",
      "kortix-prod-euc1-config-watch-session-5xx-rate",
      "kortix-prod-euc1-config-watch-session-latency-p95",
      "kortix-prod-euc1-config-watch-session-latency-p99",
      "kortix-prod-euc1-config-watch-config-releases-errors",
      "kortix-prod-euc1-config-watch-drives-errors",
      "kortix-prod-euc1-config-watch-repo-sync-errors",
    ])
    error_message = "The config watch has exactly these 11 alarms."
  }

  assert {
    condition = alltrue([
      for alarm in concat(
        [aws_cloudwatch_metric_alarm.config_watch_api_cpu, aws_cloudwatch_metric_alarm.config_watch_git_reads],
        values(aws_cloudwatch_metric_alarm.config_watch_5xx_rate),
        values(aws_cloudwatch_metric_alarm.config_watch_latency),
        values(aws_cloudwatch_metric_alarm.config_watch_error_lines),
      ) :
      startswith(alarm.alarm_name, "kortix-prod-euc1-config-watch-") &&
      length(alarm.alarm_actions) == 0 &&
      length(alarm.ok_actions) == 0 &&
      length(alarm.insufficient_data_actions) == 0 &&
      !contains(keys(alarm.tags), "Control")
    ])
    error_message = "Every config watch alarm has the kortix-prod-euc1-config-watch- prefix, no alarm, OK or insufficient-data action, and no Control tag: it notifies nobody and is no SOC 2 evidence."
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.config_watch_api_cpu.namespace == "AWS/ECS" &&
      aws_cloudwatch_metric_alarm.config_watch_api_cpu.metric_name == "CPUUtilization" &&
      aws_cloudwatch_metric_alarm.config_watch_api_cpu.statistic == "Average" &&
      aws_cloudwatch_metric_alarm.config_watch_api_cpu.dimensions.ClusterName == "kortix-prod-euc1" &&
      aws_cloudwatch_metric_alarm.config_watch_api_cpu.dimensions.ServiceName == "kortix-prod-euc1" &&
      aws_cloudwatch_metric_alarm.config_watch_api_cpu.period == 60 &&
      aws_cloudwatch_metric_alarm.config_watch_api_cpu.evaluation_periods == 5 &&
      aws_cloudwatch_metric_alarm.config_watch_api_cpu.datapoints_to_alarm == 5 &&
      aws_cloudwatch_metric_alarm.config_watch_api_cpu.threshold == 85
    )
    error_message = "The CPU alarm watches the Average over the prod API web service's tasks (not the worker) above 85 % for 5 one-minute periods in a row."
  }

  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.config_watch_git_reads.pattern == "{ $.kortix_metric = \"config_git_reads\" && $.reads >= 0 }" &&
      aws_cloudwatch_log_metric_filter.config_watch_git_reads.metric_transformation[0].value == "$.reads" &&
      aws_cloudwatch_log_metric_filter.config_watch_git_reads.metric_transformation[0].default_value == null &&
      aws_cloudwatch_metric_alarm.config_watch_git_reads.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.config_watch_git_reads.threshold == 30000 &&
      aws_cloudwatch_metric_alarm.config_watch_git_reads.treat_missing_data == "missing"
    )
    error_message = "The git-reads alarm sums $.reads of the config_git_reads metric line, and shows INSUFFICIENT_DATA (no default 0) until that line exists."
  }

  assert {
    condition = alltrue([
      for filter in concat(
        [aws_cloudwatch_log_metric_filter.config_watch_git_reads],
        values(aws_cloudwatch_log_metric_filter.config_watch_requests),
        values(aws_cloudwatch_log_metric_filter.config_watch_error_lines),
      ) : filter.log_group_name == "/ecs/kortix-prod-euc1" && startswith(filter.name, "kortix-prod-euc1-config-watch-")
    ])
    error_message = "Every config watch filter reads the prod API log group and has the config watch prefix."
  }

  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.config_watch_requests["config-requests"].pattern == "[ts, level, w1=\"Request\", w2=\"completed:\", method, path=\"/v1/workspaces/*/config*\" || path=\"/v1/projects/*/config*\" || path=\"/v1/workspaces/*/files*\" || path=\"/v1/projects/*/files*\" || path=\"/v1/drives*\", status, duration, ...]" &&
      aws_cloudwatch_log_metric_filter.config_watch_requests["session-requests"].pattern == "[ts, level, w1=\"Request\", w2=\"completed:\", method=POST, path=\"/v1/workspaces/*/sessions\" || path=\"/v1/projects/*/sessions\" || path=\"/v1/workspaces/*/sessions/*/start\" || path=\"/v1/projects/*/sessions/*/start\", status, duration, ...]" &&
      strcontains(aws_cloudwatch_log_metric_filter.config_watch_requests["config-server-errors"].pattern, ", status=5*, duration, ...]") &&
      strcontains(aws_cloudwatch_log_metric_filter.config_watch_requests["session-server-errors"].pattern, ", status=5*, duration, ...]") &&
      alltrue([for filter in values(aws_cloudwatch_log_metric_filter.config_watch_requests) : !strcontains(filter.pattern, "route")])
    )
    error_message = "The route groups match the logged path (no pattern reads the JSON, which differs between API builds), and the session group only POST create and start."
  }

  assert {
    condition = (
      strcontains(aws_cloudwatch_log_metric_filter.config_watch_requests["config-p95-slow"].pattern, "duration=%1[0-9][0-9]{3}ms$|[2-9][0-9]{4}ms$|[0-9]{6}[0-9]*ms$%") &&
      strcontains(aws_cloudwatch_log_metric_filter.config_watch_requests["config-p99-slow"].pattern, "duration=%2[0-9][0-9]{3}ms$|[3-9][0-9]{4}ms$|[0-9]{6}[0-9]*ms$%") &&
      strcontains(aws_cloudwatch_log_metric_filter.config_watch_requests["session-p95-slow"].pattern, "duration=%1[5-9][0-9]{3}ms$|[2-9][0-9]{4}ms$|[0-9]{6}[0-9]*ms$%") &&
      strcontains(aws_cloudwatch_log_metric_filter.config_watch_requests["session-p99-slow"].pattern, "duration=%1[6-9][0-9]{3}ms$|[2-9][0-9]{4}ms$|[0-9]{6}[0-9]*ms$%")
    )
    error_message = "The default slow filters count requests of at least 10 s and 20 s (config) and 15 s and 16 s (session)."
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.config_watch_latency["config-p95"].threshold == 5 &&
      aws_cloudwatch_metric_alarm.config_watch_latency["config-p99"].threshold == 1 &&
      aws_cloudwatch_metric_alarm.config_watch_latency["session-p95"].evaluation_periods == 2 &&
      aws_cloudwatch_metric_alarm.config_watch_latency["session-p99"].datapoints_to_alarm == 2 &&
      aws_cloudwatch_metric_alarm.config_watch_5xx_rate["config"].threshold == 2 &&
      aws_cloudwatch_metric_alarm.config_watch_5xx_rate["session"].threshold == 2 &&
      startswith(one([for q in aws_cloudwatch_metric_alarm.config_watch_5xx_rate["config"].metric_query : q.expression if q.id == "rate"]), "IF(req >= 50,") &&
      startswith(one([for q in aws_cloudwatch_metric_alarm.config_watch_5xx_rate["session"].metric_query : q.expression if q.id == "rate"]), "IF(req >= 20,") &&
      startswith(one([for q in aws_cloudwatch_metric_alarm.config_watch_latency["config-p99"].metric_query : q.expression if q.id == "slow"]), "IF(req >= 50,") &&
      startswith(one([for q in aws_cloudwatch_metric_alarm.config_watch_latency["session-p95"].metric_query : q.expression if q.id == "slow"]), "IF(req >= 20,")
    )
    error_message = "p95 fires when more than 5 % of requests are slow, p99 at 1 %, both for two 5-minute periods; 5xx above 2 %; a rate counts only with at least 50 config or 20 session requests in the 5 minutes."
  }

  assert {
    # CloudWatch allows 5 filters with a regex per log group.
    condition = (
      length([for filter in values(aws_cloudwatch_log_metric_filter.config_watch_requests) : filter if strcontains(filter.pattern, "%")]) == 4 &&
      alltrue([for filter in values(aws_cloudwatch_log_metric_filter.config_watch_error_lines) : !strcontains(filter.pattern, "%")]) &&
      !strcontains(aws_cloudwatch_log_metric_filter.config_watch_git_reads.pattern, "%")
    )
    error_message = "The config watch adds exactly 4 filters with a regex to the prod API log group."
  }

  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.config_watch_error_lines["config-releases"].pattern == "\"[config-releases]\" -\"[INFO]\" -\"[DEBUG]\" -\"pruned\" -\"broadcast listening\"" &&
      aws_cloudwatch_log_metric_filter.config_watch_error_lines["drives"].pattern == "\"[drives]\" -\"[INFO]\" -\"[DEBUG]\"" &&
      aws_cloudwatch_log_metric_filter.config_watch_error_lines["repo-sync"].pattern == "\"[repo-sync]\" -\"[INFO]\" -\"[DEBUG]\"" &&
      aws_cloudwatch_metric_alarm.config_watch_error_lines["config-releases"].threshold == 3 &&
      aws_cloudwatch_metric_alarm.config_watch_error_lines["drives"].threshold == 20 &&
      aws_cloudwatch_metric_alarm.config_watch_error_lines["repo-sync"].threshold == 10
    )
    error_message = "The error-line filters count every non-INFO, non-DEBUG line with their prefix except the two config-releases console.log lines; the alarms fire above 3, 20 and 10 lines in 5 minutes."
  }
}

run "latency_regex_covers_1_to_99_seconds" {
  command = plan

  variables {
    config_watch_latency_seconds = {
      config_p95  = 1
      config_p99  = 90
      session_p95 = 9
      session_p99 = 99
    }
  }

  assert {
    condition = (
      strcontains(aws_cloudwatch_log_metric_filter.config_watch_requests["config-p95-slow"].pattern, "duration=%[1-9][0-9]{3}ms$|[0-9]{5}[0-9]*ms$%") &&
      strcontains(aws_cloudwatch_log_metric_filter.config_watch_requests["config-p99-slow"].pattern, "duration=%9[0-9][0-9]{3}ms$|[0-9]{6}[0-9]*ms$%") &&
      strcontains(aws_cloudwatch_log_metric_filter.config_watch_requests["session-p95-slow"].pattern, "duration=%[9-9][0-9]{3}ms$|[0-9]{5}[0-9]*ms$%") &&
      strcontains(aws_cloudwatch_log_metric_filter.config_watch_requests["session-p99-slow"].pattern, "duration=%9[9-9][0-9]{3}ms$|[0-9]{6}[0-9]*ms$%")
    )
    error_message = "The duration regex is right at both ends of the 1-99 s range and at the 9 s / 90 s digit edges."
  }
}

run "latency_threshold_outside_1_to_99_seconds_is_refused" {
  command = plan

  variables {
    config_watch_latency_seconds = {
      config_p95  = 3
      config_p99  = 100
      session_p95 = 16
      session_p99 = 20
    }
  }

  expect_failures = [var.config_watch_latency_seconds]
}
