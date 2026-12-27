# Prod outage alarms that reach a person.
#
# Prod, 2026-12-15 13:15–13:25 UTC: slow trigger-run spend reads held every API
# database connection; about 900 requests failed and the API p95 reached 25 s.
# No alarm paged anyone. The ALB alarms in euc1-security.tf notify
# kortix-compliance-alerts, whose only subscriber writes the alert to
# CloudWatch Logs (compliance-alerts-logger.tf), and they measure the wrong
# signal for this: the latency alarm needs an Average above 30 s for 15 min
# (the API answers 503 at its 25 s deadline, so it cannot fire), and the 5xx
# alarm counts only the 5xx the load balancer generates itself.
#
# These three alarms page through Better Stack: the topic below delivers to the
# Better Stack AWS CloudWatch integration (id 190377, team Kortix: call, SMS,
# email, push, critical alert, the same as the "Prod API" uptime monitor). An
# ALARM opens a Better Stack incident and the OK that follows resolves it
# (ok_actions). The integration's HTTPS endpoint carries its own token, so it
# lives in Secrets Manager (kortix-betterstack-cloudwatch-webhook,
# eu-central-1), never in git.
#
# Thresholds come from the 7 days before the incident (2026-12-08..15, 2,016
# five-minute periods), so they fire on outages and not on normal traffic:
#
# - API latency: the main ALB's 1-minute p95 above 8 s for 3 minutes in a row.
#   The 99th percentile of 5-minute p95s was 3.06 s; the only 3-minute run
#   above 8 s was the incident (fires at 13:20, p95 24.6 s at 13:17).
# - API 5xx rate: the API's own routes (/v1/* without the sandbox proxy
#   /v1/p/*) above 2 % over 5 minutes with at least 200 requests. Normal is
#   0 % median, 0.25 % at the 99th percentile; it also fires on the 12-11 18:45
#   (13.1 %), 12-11 19:45 (6.1 %) and 12-14 16:05 (5.9 %) error spikes. The
#   ALB's target 5xx cannot measure this: on the main ALB it is 9 % at the 90th
#   percentile, almost all hosted App routes (/api/chats 502) and sandbox
#   proxy 503s that the API passes through.
# - Gateway 5xx rate: the gateway ALB's target and load balancer 5xx above 5 %
#   over 5 minutes with at least 100 requests. Incident 14.4 %; otherwise at
#   most 3.4 %. Gateway latency is not alarmed: LLM streams make its p95 18 s
#   at the 90th percentile by design.

locals {
  prod_outage_api_alb       = "kortix-prod-euc1-alb"
  prod_outage_gateway_alb   = "kortix-prod-euc1-gateway-alb"
  prod_outage_api_log_group = "/ecs/kortix-prod-euc1"
  prod_outage_namespace     = "Kortix/API"
  # One request line of the API: `[<time>] [<level>] Request completed: GET /v1/... 503 25001ms {...}`.
  # Only the API's own routes: the sandbox proxy (/v1/p/<box>/...) passes the box's status through.
  prod_outage_api_request_fields = "[ts, level, w1=\"Request\", w2=\"completed:\", method, path=\"/v1/*\" && path!=\"/v1/p/*\""
}

data "aws_lb" "prod_outage_api" {
  provider = aws.euc1
  name     = local.prod_outage_api_alb
}

data "aws_lb" "prod_outage_gateway" {
  provider = aws.euc1
  name     = local.prod_outage_gateway_alb
}

data "aws_secretsmanager_secret_version" "betterstack_cloudwatch_webhook" {
  provider  = aws.euc1
  secret_id = "kortix-betterstack-cloudwatch-webhook"
}

resource "aws_sns_topic" "euc1_prod_outage" {
  provider          = aws.euc1
  name              = "kortix-prod-euc1-outage-alerts"
  kms_master_key_id = aws_kms_key.euc1_alerts.arn
  tags = {
    ManagedBy  = "terraform"
    Stack      = "compliance-monitoring"
    Compliance = "soc2"
  }
}

data "aws_iam_policy_document" "euc1_prod_outage" {
  statement {
    sid       = "AllowDrataSubscriptionInspection"
    actions   = ["SNS:GetTopicAttributes", "SNS:ListSubscriptionsByTopic"]
    resources = [aws_sns_topic.euc1_prod_outage.arn]
    principals {
      type        = "AWS"
      identifiers = [local.drata_autopilot_role_arn]
    }
  }

  statement {
    sid = "TopicOwnerAdministration"
    actions = [
      "SNS:AddPermission",
      "SNS:DeleteTopic",
      "SNS:GetTopicAttributes",
      "SNS:ListSubscriptionsByTopic",
      "SNS:Publish",
      "SNS:RemovePermission",
      "SNS:SetTopicAttributes",
      "SNS:Subscribe",
    ]
    resources = [aws_sns_topic.euc1_prod_outage.arn]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${local.account_id}:root"]
    }
  }

  statement {
    sid       = "AllowCloudWatchAlarmPublish"
    actions   = ["SNS:Publish"]
    resources = [aws_sns_topic.euc1_prod_outage.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:cloudwatch:eu-central-1:${local.account_id}:alarm:kortix-prod-euc1-*"]
    }
  }
}

resource "aws_sns_topic_policy" "euc1_prod_outage" {
  provider = aws.euc1
  arn      = aws_sns_topic.euc1_prod_outage.arn
  policy   = data.aws_iam_policy_document.euc1_prod_outage.json
}

# Better Stack confirms the SNS subscription itself on the first request.
resource "aws_sns_topic_subscription" "euc1_prod_outage_betterstack" {
  provider               = aws.euc1
  topic_arn              = aws_sns_topic.euc1_prod_outage.arn
  protocol               = "https"
  endpoint               = data.aws_secretsmanager_secret_version.betterstack_cloudwatch_webhook.secret_string
  endpoint_auto_confirms = true
}

resource "aws_cloudwatch_log_metric_filter" "prod_api_requests" {
  provider       = aws.euc1
  name           = "kortix-prod-euc1-api-v1-requests"
  log_group_name = local.prod_outage_api_log_group
  pattern        = "${local.prod_outage_api_request_fields}, status, ...]"
  metric_transformation {
    name          = "ProdV1Requests"
    namespace     = local.prod_outage_namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_log_metric_filter" "prod_api_server_errors" {
  provider       = aws.euc1
  name           = "kortix-prod-euc1-api-v1-server-errors"
  log_group_name = local.prod_outage_api_log_group
  pattern        = "${local.prod_outage_api_request_fields}, status=5*, ...]"
  metric_transformation {
    name          = "ProdV1ServerErrors"
    namespace     = local.prod_outage_namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "prod_api_latency_p95" {
  provider            = aws.euc1
  alarm_name          = "kortix-prod-euc1-api-latency-p95"
  alarm_description   = "Prod API is slow: the main ALB p95 response time is above 8 s for 3 minutes (normal: about 1 s). Check the API pool waits (db_pool_wait_suspected) and the slowest queries first."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "TargetResponseTime"
  dimensions          = { LoadBalancer = data.aws_lb.prod_outage_api.arn_suffix }
  extended_statistic  = "p95"
  period              = 60
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = 8
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.euc1_prod_outage.arn, aws_sns_topic.euc1_alerts.arn]
  ok_actions          = [aws_sns_topic.euc1_prod_outage.arn]
  tags                = local.alarm_tags
}

resource "aws_cloudwatch_metric_alarm" "prod_api_5xx_rate" {
  provider            = aws.euc1
  alarm_name          = "kortix-prod-euc1-api-5xx-rate"
  alarm_description   = "Prod API errors: more than 2 % of the API's own /v1 requests (sandbox proxy excluded) answered 5xx over 5 minutes (normal: under 0.25 %)."
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 2
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.euc1_prod_outage.arn, aws_sns_topic.euc1_alerts.arn]
  ok_actions          = [aws_sns_topic.euc1_prod_outage.arn]
  tags                = local.alarm_tags

  metric_query {
    id          = "rate"
    expression  = "IF(req >= 200, 100 * err / req, 0)"
    label       = "API /v1 5xx %"
    return_data = true
  }
  metric_query {
    id = "req"
    metric {
      namespace   = local.prod_outage_namespace
      metric_name = aws_cloudwatch_log_metric_filter.prod_api_requests.metric_transformation[0].name
      period      = 300
      stat        = "Sum"
    }
  }
  metric_query {
    id = "err"
    metric {
      namespace   = local.prod_outage_namespace
      metric_name = aws_cloudwatch_log_metric_filter.prod_api_server_errors.metric_transformation[0].name
      period      = 300
      stat        = "Sum"
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "prod_gateway_5xx_rate" {
  provider            = aws.euc1
  alarm_name          = "kortix-prod-euc1-gateway-5xx-rate"
  alarm_description   = "Prod LLM gateway errors: more than 5 % of gateway requests answered 5xx over 5 minutes (normal: under 2 %). Check the API's /internal/gateway/authorize latency and the model providers."
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 5
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.euc1_prod_outage.arn, aws_sns_topic.euc1_alerts.arn]
  ok_actions          = [aws_sns_topic.euc1_prod_outage.arn]
  tags                = local.alarm_tags

  metric_query {
    id          = "rate"
    expression  = "IF(req >= 100, 100 * (FILL(target, 0) + FILL(elb, 0)) / req, 0)"
    label       = "Gateway 5xx %"
    return_data = true
  }
  metric_query {
    id = "req"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "RequestCount"
      dimensions  = { LoadBalancer = data.aws_lb.prod_outage_gateway.arn_suffix }
      period      = 300
      stat        = "Sum"
    }
  }
  metric_query {
    id = "target"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_Target_5XX_Count"
      dimensions  = { LoadBalancer = data.aws_lb.prod_outage_gateway.arn_suffix }
      period      = 300
      stat        = "Sum"
    }
  }
  metric_query {
    id = "elb"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_ELB_5XX_Count"
      dimensions  = { LoadBalancer = data.aws_lb.prod_outage_gateway.arn_suffix }
      period      = 300
      stat        = "Sum"
    }
  }
}
