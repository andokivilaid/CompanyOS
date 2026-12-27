# Only pure IAM document generation uses the real provider; no AWS requests.
provider "aws" {
  alias                       = "offline"
  region                      = "us-west-2"
  access_key                  = "synthetic"
  secret_key                  = "synthetic"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}

mock_provider "aws" {
  alias           = "euw2"
  override_during = plan
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-west-2:123456789012:log-group:synthetic" }
  }
  mock_data "aws_lbs" {
    defaults = { arns = [] }
  }
  mock_data "aws_instances" {
    defaults = { ids = [] }
  }
  mock_data "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:eu-west-2:123456789012:synthetic-alerts" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
}

mock_provider "aws" {
  alias           = "use2"
  override_during = plan
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:us-east-2:123456789012:log-group:synthetic" }
  }
  mock_data "aws_lbs" {
    defaults = { arns = [] }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
}

mock_provider "aws" {
  alias           = "euc1"
  override_during = plan
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-central-1:123456789012:log-group:synthetic" }
  }
  mock_data "aws_lbs" {
    defaults = { arns = [] }
  }
  mock_data "aws_vpcs" {
    defaults = { ids = [] }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:eu-central-1:123456789012:synthetic-alerts" }
  }
}

override_data {
  target = data.aws_caller_identity.current
  values = { account_id = "123456789012" }
}

override_data {
  target = data.aws_iam_role.flow_logs
  values = { arn = "arn:aws:iam::123456789012:role/synthetic-flow-logs" }
}

override_resource {
  target          = aws_cloudwatch_log_group.euc1_ec2_cpu_reconciler
  override_during = plan
  values          = { arn = "arn:aws:logs:eu-central-1:123456789012:log-group:synthetic-cpu-reconciler" }
}

override_resource {
  target          = aws_lambda_function.euc1_ec2_cpu_reconciler
  override_during = plan
  values          = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:synthetic-cpu-reconciler" }
}

override_resource {
  target          = aws_cloudwatch_event_rule.euc1_ec2_running
  override_during = plan
  values          = { arn = "arn:aws:events:eu-central-1:123456789012:rule/synthetic-running" }
}

override_resource {
  target          = aws_cloudwatch_event_rule.euc1_ec2_cpu_reconcile_schedule
  override_during = plan
  values          = { arn = "arn:aws:events:eu-central-1:123456789012:rule/synthetic-schedule" }
}

run "regional_cpu_repair" {
  command = plan
  providers = {
    aws      = aws.offline
    aws.euw2 = aws.euw2
    aws.use2 = aws.use2
    aws.euc1 = aws.euc1
  }

  assert {
    condition = toset(one([
      for statement in data.aws_iam_policy_document.ec2_cpu_reconciler.statement :
      statement.resources if statement.sid == "ReconcileDcf86CpuAlarms"
      ])) == toset([
      "arn:aws:cloudwatch:eu-west-2:123456789012:alarm:compliance-*-cpu-high",
      "arn:aws:cloudwatch:eu-central-1:123456789012:alarm:compliance-*-cpu-high",
    ])
    error_message = "CPU alarm writes must cover London and Frankfurt, scoped to only compliance CPU alarms."
  }

  assert {
    condition = alltrue([
      for statement in data.aws_iam_policy_document.ec2_cpu_reconciler.statement :
      statement.sid != "ReconcileDcf86CpuAlarms" ||
      statement.actions == toset(["cloudwatch:PutMetricAlarm", "cloudwatch:TagResource"])
    ])
    error_message = "CPU reconciliation must not gain deletion or unrelated write permissions."
  }

  assert {
    condition = alltrue([
      for function in [aws_lambda_function.euw2_ec2_cpu_reconciler, aws_lambda_function.euc1_ec2_cpu_reconciler] :
      function.handler == "ec2_cpu_alarm_reconciler.lambda_handler" &&
      function.filename == data.archive_file.ec2_cpu_alarm_reconciler.output_path &&
      function.reserved_concurrent_executions == 1 && function.timeout == 30
      ]) && (
      aws_lambda_function.euc1_ec2_cpu_reconciler.environment[0].variables.ALERT_TOPIC_ARN ==
      "arn:aws:sns:eu-central-1:123456789012:synthetic-alerts"
      ) && (
      aws_lambda_function.euw2_ec2_cpu_reconciler.environment[0].variables.ALERT_TOPIC_ARN ==
      "arn:aws:sns:eu-west-2:123456789012:synthetic-alerts"
    )
    error_message = "Both regions must deploy the shared handler with their own notification topic."
  }

  assert {
    condition = alltrue([
      for event in [aws_cloudwatch_event_rule.euw2_ec2_running, aws_cloudwatch_event_rule.euc1_ec2_running] :
      jsondecode(event.event_pattern).source == ["aws.ec2"] &&
      jsondecode(event.event_pattern).detail-type == ["EC2 Instance State-change Notification"] &&
      jsondecode(event.event_pattern).detail.state == ["running"]
      ]) && alltrue([
      for schedule in [aws_cloudwatch_event_rule.euw2_ec2_cpu_reconcile_schedule, aws_cloudwatch_event_rule.euc1_ec2_cpu_reconcile_schedule] :
      schedule.schedule_expression == "rate(5 minutes)"
    ])
    error_message = "Both regions need running-state triggers and five-minute repair schedules."
  }

  assert {
    condition = (
      aws_cloudwatch_event_target.euc1_ec2_running.rule == aws_cloudwatch_event_rule.euc1_ec2_running.name &&
      aws_cloudwatch_event_target.euc1_ec2_running.arn == aws_lambda_function.euc1_ec2_cpu_reconciler.arn &&
      aws_cloudwatch_event_target.euc1_ec2_cpu_reconcile_schedule.rule == aws_cloudwatch_event_rule.euc1_ec2_cpu_reconcile_schedule.name &&
      aws_cloudwatch_event_target.euc1_ec2_cpu_reconcile_schedule.arn == aws_lambda_function.euc1_ec2_cpu_reconciler.arn &&
      aws_lambda_permission.euc1_ec2_running.source_arn == aws_cloudwatch_event_rule.euc1_ec2_running.arn &&
      aws_lambda_permission.euc1_ec2_cpu_reconcile_schedule.source_arn == aws_cloudwatch_event_rule.euc1_ec2_cpu_reconcile_schedule.arn
      ) && alltrue([
        for permission in [aws_lambda_permission.euc1_ec2_running, aws_lambda_permission.euc1_ec2_cpu_reconcile_schedule] :
        permission.function_name == aws_lambda_function.euc1_ec2_cpu_reconciler.function_name &&
        permission.principal == "events.amazonaws.com" && permission.action == "lambda:InvokeFunction"
    ])
    error_message = "Only the regional event and schedule may invoke the Frankfurt CPU function."
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.euc1_ec2_cpu_reconciler_errors.namespace == "AWS/Lambda" &&
      aws_cloudwatch_metric_alarm.euc1_ec2_cpu_reconciler_errors.metric_name == "Errors" &&
      aws_cloudwatch_metric_alarm.euc1_ec2_cpu_reconciler_errors.dimensions.FunctionName == aws_lambda_function.euc1_ec2_cpu_reconciler.function_name &&
      aws_cloudwatch_metric_alarm.euc1_ec2_cpu_reconciler_errors.alarm_actions == toset([aws_sns_topic.euc1_alerts.arn]) &&
      aws_cloudwatch_log_group.euc1_ec2_cpu_reconciler.retention_in_days == 365
      ) && contains(one([
        for statement in data.aws_iam_policy_document.ec2_cpu_reconciler.statement :
        statement.resources if statement.sid == "WriteFunctionLogs"
    ]), "${aws_cloudwatch_log_group.euc1_ec2_cpu_reconciler.arn}:*")
    error_message = "The Frankfurt CPU reconciler must write retained logs and notify on errors."
  }
}
