# The onboarding chat's daily AI limit, as a Better Stack incident.
#
# Before the signup trial Kortix pays for the chat's AI. All new people
# together have one daily total (apps/api/src/projects/lib/onboarding-chat/spend.ts).
# The call that crosses the limit logs one line, once a UTC day; the chat then
# stops until midnight UTC and new people get the usual setup.
#
# A normal day stays far below the limit, so the line means abuse or a much
# larger number of sign-ups. The alarm goes to the outage topic of
# prod-outage-alarms.tf, which opens the incident. It has no ok_actions: the
# metric is back to 0 five minutes later while the chat is still closed, so a
# person resolves the incident.

locals {
  # DAILY_LIMIT_LINE in spend.ts. Change both together.
  onboarding_chat_limit_line = "[onboarding-chat] daily AI limit reached"
}

resource "aws_cloudwatch_log_metric_filter" "onboarding_chat_daily_limit" {
  provider       = aws.euc1
  name           = "kortix-prod-euc1-onboarding-chat-daily-limit"
  log_group_name = local.prod_outage_api_log_group
  pattern        = "\"${local.onboarding_chat_limit_line}\""
  metric_transformation {
    name          = "OnboardingChatDailyLimit"
    namespace     = local.prod_outage_namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "onboarding_chat_daily_limit" {
  provider            = aws.euc1
  alarm_name          = "kortix-prod-euc1-onboarding-chat-daily-limit"
  alarm_description   = "The onboarding chat spent its daily AI limit. It is closed until midnight UTC and new people get the usual setup. Check sign-ups for abuse (many new accounts from one source) and the PostHog tile 'Onboarding chat: AI cost per connected card'."
  namespace           = local.prod_outage_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.onboarding_chat_daily_limit.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.euc1_prod_outage.arn]
  ok_actions          = []
  tags                = local.alarm_tags
}
