# Config v2 watch: the alarms an agent reads during the config volume rollout.
#
# Workspaces move from git-backed config to a versioned config volume (the
# per-workspace flag `config_volume`). The first prod switch regressed: API CPU
# spikes that followed repeated git reads, and infra errors on the config path.
# Before a wider rollout, prod runs a 72-hour watch with no error. These alarms
# are that watch. The runbook (what each alarm means, the commands, the Logs
# Insights query behind each metric, and what "72 hours with no error" means)
# is `.agents/skills/learnings/work/config-volume/watch.md`.
#
# Nobody is paged or notified. No alarm here has an alarm, OK or
# insufficient-data action; an agent reads their state on demand. Every alarm
# name starts with `kortix-prod-euc1-config-watch-`, so one prefix lists all
# of them. They carry no `Control` tag: they are not evidence for a SOC 2
# control. `tests/config_watch_alarms.tftest.hcl` checks the names, the empty
# actions and the patterns with mocked AWS reads.
#
# Why here and not in modules/ecs-api, where the worker CPU alarm lives: that
# module's alarms are permanent, exist in every environment and notify the
# alerts topic, and the environment roots apply them. This set is prod only,
# temporary, notifies nobody, and goes away in one file when the rollout ends.
# This root applies on every merge to dev (terraform-apply-global.yml).
#
# The alarms:
# - api-cpu-high: the API web service above 85 % CPU for 5 minutes in a row
#   (AWS/ECS CPUUtilization of the web service, statistic Average: the mean
#   over its tasks). The worker has its own alarm (modules/ecs-api).
# - git-reads: the git processes the API starts on workspace stores, summed
#   over every workspace and process, from the `config_git_reads` metric line
#   (apps/api/src/lib/config-git-reads.ts). The per-workspace
#   `config git reads` lines hold the same counts, but a metric filter cannot
#   read a number from them: they are not JSON events. Until an API build that
#   writes the metric line runs in prod, this alarm has no data and shows
#   INSUFFICIENT_DATA.
# - config-5xx-rate, config-latency-p95, config-latency-p99: the API routes
#   that read or write config and files: every path under
#   /v1/{workspaces,projects}/<id>/ with a `/config` or `/files` part
#   (workspace config versions, changes, export, restore and archives,
#   workspace files, agent and session config, drive-sync and workspace-volume
#   files), and /v1/drives*. That is 97 routes of
#   tests/spec/routes.generated.json.
# - session-5xx-rate, session-latency-p95, session-latency-p99: session create
#   (POST /v1/{workspaces,projects}/<id>/sessions) and start
#   (POST .../sessions/<id>/start), 4 routes. They are apart from the config
#   routes: /start holds the request up to 15 s while the box boots
#   (START_AWAIT_MAX_MS), so its latency is not comparable.
# - config-releases-errors, drives-errors, repo-sync-errors: warn and error
#   lines with the prefix `[config-releases]`, `[drives]` or `[repo-sync]`
#   (GitHub sync). The pattern counts every line with the prefix that is not an
#   INFO or DEBUG line, so the `console.warn` lines of config-releases, which
#   carry no level, count too. Two `console.log` lines of config-releases carry
#   no level either, and their text excludes them: `pruned ...` (builder.ts)
#   and `base-move broadcast listening ...` (pg-broadcast.ts, once per process
#   start).
#
# How the patterns read the request line. The line is
#   [<time>] [INFO] Request completed: GET /v1/workspaces/<id>/config/versions 200 41ms {...}
# The route group is matched on the path. A `*` in a CloudWatch pattern
# matches any text, `/` included, so `/v1/workspaces/*/config*` holds every
# path under a workspace with a `/config` part; the logged path has no query
# string. The JSON after the duration differs between API builds (newer builds
# add `http_route`), so no pattern reads it. The duration is `<n>ms`, and a
# metric filter cannot publish that as a number. So each percentile alarm
# counts the requests that took at least its threshold: p95 is at or above T
# exactly when more than 5 % of the requests took T or longer (p99: more than
# 1 %). A regex on the duration field counts them. CloudWatch allows 2 regex
# per pattern and 5 filters with a regex per log group. This file adds 4. No
# other filter on the log group uses a regex (checked in prod on 2026-12-23;
# watch.md has the command).
#
# Thresholds. Each one comes from 7 days of prod data, 2026-12-16 13:40 to
# 2026-12-23 13:40 UTC (2,016 five-minute periods), read-only: CloudWatch
# metric statistics for the CPU, Logs Insights on the API log for the rest.
# For each alarm the value of its metric in every evaluation period was
# computed and the alarm was replayed, so it fires on the regressions of that
# week and not on normal traffic. The week holds the first config volume
# switch of a prod workspace (12-20), its re-switch (12-22), and bursts of git
# reads that load the whole API fleet. watch.md has the queries.
# - CPU, Average above 85 % for 5 minutes. The per-minute Average had its
#   median at 19 %, p90 at 32 % and p99 at 70 %. It would have fired 6 times,
#   each in a 5-minute period above the git-reads threshold: 12-17 11:42,
#   12-19 14:16, 12-22 12:24 (the re-switch), 12-22 17:26, 12-22 23:38,
#   12-23 11:55. The Maximum (the busiest task) is no signal: its p90 was
#   90 %, and it stayed above 80 % for 5 minutes about 80 times in the week.
# - git reads, more than 30,000 in 5 minutes. In periods above it, the
#   highest 5-minute CPU Average had its p90 at 74-100 %; in periods below
#   two thirds of it, under 55 %. The sum had its median at about an eighth of
#   the threshold, and the highest period of 12-23 outside a burst was about a
#   quarter. The alarm would have fired about 67 times in the week, once per
#   burst, most of them one or two periods long. The 72-hour watch needs a
#   prod build without these bursts.
# - Request guard, at least 50 config requests or 20 session requests in the
#   5 minutes, or the rate and percentile alarms read 0. The config guard held
#   in 99 % of the periods, the session guard in 76 %.
# - Config 5xx, more than 2 % over 5 minutes. Median 0 %, p99 0 %, p99.9
#   2.6 %, maximum 7 %. It would have fired 4 times, all on 12-22 during the
#   re-switch: 11:25, 12:20, 13:35, 13:55. Session 5xx stayed at 0 % in every
#   period; it keeps the same 2 %.
# - Config p95 at least 10 s for two periods in a row. The 5-minute p95 had
#   its median at 1.3 s, p90 at 2.8 s and p99 at 14.9 s. It would have fired
#   6 times: 12-20 17:25 (the first switch), 12-21 19:35, and 12-22 12:20,
#   13:40, 14:45 and 17:25; never from 12-16 to 12-19. At 8 s it fires 9
#   times, also on 12-17; at 15 s only twice.
# - Config p99 at least 20 s for two periods in a row. The 5-minute p99 had
#   its median at 1.9 s, p90 at 9.7 s and p99 at 27.8 s (the API answers 503 at
#   25 s). It would have fired 11 times, 3 on 12-21 and 8 on 12-22; never
#   from 12-16 to 12-20.
# - Session p95 at least 15 s for two periods in a row: more than 5 % of the
#   creates and starts waited the whole /start hold. The 5-minute p95 had its
#   median at 0.5 s, p90 at 3.0 s and p99 at 15.3 s. It would have fired 5
#   times: 12-21 05:05, 10:50, 13:20, 13:50 (starts at the hold) and 12-22 12:20
#   (the re-switch). At 16 s it never fires, not even on 12-22.
# - Session p99 at least 16 s for two periods in a row: more than 1 % of the
#   requests ran past the hold. The 5-minute p99 had its median at 1.4 s, p90
#   at 8.6 s and p99 at 18.5 s. It would have fired 3 times, all on 12-22:
#   05:05, 12:20 and 14:45.
# - Warn and error lines, more than 3 (config-releases), 20 (drives) or 10
#   (repo-sync) in 5 minutes: above the most of the week, which was 1, 13
#   and 7. Config-releases had such a line in 0.5 % of the periods, drives in
#   7 % (failed storage calls and conflict scans), repo-sync in 0.6 % (all on
#   12-22 and 12-23). None of the three would have fired.

variable "config_watch_api_cpu_percent" {
  description = "Config watch: the API web service's CPU Average (%) that is too high for 5 minutes in a row."
  type        = number
  default     = 85
}

variable "config_watch_git_reads_per_5m" {
  description = "Config watch: git reads by the API, summed over every workspace, that are too many in 5 minutes."
  type        = number
  default     = 30000
}

variable "config_watch_5xx_percent" {
  description = "Config watch: the 5xx share (%) of the config routes or the session routes that is too high over 5 minutes."
  type        = number
  default     = 2
}

variable "config_watch_min_requests_per_5m" {
  description = "Config watch: the requests each route group needs in 5 minutes before its 5xx rate or percentile alarm can fire."
  type = object({
    config  = number
    session = number
  })
  default = {
    config  = 50
    session = 20
  }
}

variable "config_watch_latency_seconds" {
  description = "Config watch: the p95 and p99 latency (whole seconds) at or above which each route group is too slow."
  type = object({
    config_p95  = number
    config_p99  = number
    session_p95 = number
    session_p99 = number
  })
  default = {
    config_p95  = 10
    config_p99  = 20
    session_p95 = 15
    session_p99 = 16
  }
  validation {
    condition     = alltrue([for s in values(var.config_watch_latency_seconds) : s >= 1 && s <= 99 && floor(s) == s])
    error_message = "Each latency threshold is a whole number of seconds from 1 to 99: the duration regex is built for that range."
  }
}

variable "config_watch_error_lines_per_5m" {
  description = "Config watch: the warn and error lines per prefix that are too many in 5 minutes."
  type = object({
    config_releases = number
    drives          = number
    repo_sync       = number
  })
  default = {
    config_releases = 3
    drives          = 20
    repo_sync       = 10
  }
}

locals {
  config_watch_prefix    = "kortix-prod-euc1-config-watch"
  config_watch_namespace = "Kortix/ConfigWatch"
  config_watch_tags = {
    ManagedBy = "terraform"
    Stack     = "compliance-monitoring"
    Purpose   = "config-volume-watch"
  }

  # The method and path conditions of each route group. A `*` matches any
  # text, `/` included.
  config_watch_route_groups = {
    config = {
      label        = "config and file routes (.../config*, .../files*, /v1/drives*)"
      metric       = "Config"
      method       = "method"
      path         = "path=\"/v1/workspaces/*/config*\" || path=\"/v1/projects/*/config*\" || path=\"/v1/workspaces/*/files*\" || path=\"/v1/projects/*/files*\" || path=\"/v1/drives*\""
      min_requests = var.config_watch_min_requests_per_5m.config
    }
    session = {
      label        = "session create and start (POST .../sessions, POST .../sessions/<id>/start)"
      metric       = "Session"
      method       = "method=POST"
      path         = "path=\"/v1/workspaces/*/sessions\" || path=\"/v1/projects/*/sessions\" || path=\"/v1/workspaces/*/sessions/*/start\" || path=\"/v1/projects/*/sessions/*/start\""
      min_requests = var.config_watch_min_requests_per_5m.session
    }
  }

  config_watch_latency = {
    config-p95  = { group = "config", percentile = 95, seconds = var.config_watch_latency_seconds.config_p95 }
    config-p99  = { group = "config", percentile = 99, seconds = var.config_watch_latency_seconds.config_p99 }
    session-p95 = { group = "session", percentile = 95, seconds = var.config_watch_latency_seconds.session_p95 }
    session-p99 = { group = "session", percentile = 99, seconds = var.config_watch_latency_seconds.session_p99 }
  }

  # "The duration field is at least S seconds" (S from 1 to 99) as one
  # CloudWatch regex. It has no group (CloudWatch has none) and no comma (a
  # comma separates the fields of the pattern). Whether CloudWatch matches the
  # whole field or a part of it, the answer is the same: a part that matches is
  # the field's tail, and a longer number is a slower request.
  config_watch_at_least = {
    for name, l in local.config_watch_latency : name => (
      l.seconds < 10
      ? "[${l.seconds}-9][0-9]{3}ms$|[0-9]{5}[0-9]*ms$"
      : join("|", concat(
        ["${floor(l.seconds / 10)}[${l.seconds % 10}-9][0-9]{3}ms$"],
        floor(l.seconds / 10) < 9 ? ["[${floor(l.seconds / 10) + 1}-9][0-9]{4}ms$"] : [],
        ["[0-9]{6}[0-9]*ms$"],
      ))
    )
  }

  config_watch_request_filters = merge(
    {
      for group, g in local.config_watch_route_groups : "${group}-requests" => {
        metric  = "${g.metric}Requests"
        pattern = "[ts, level, w1=\"Request\", w2=\"completed:\", ${g.method}, ${g.path}, status, duration, ...]"
      }
    },
    {
      for group, g in local.config_watch_route_groups : "${group}-server-errors" => {
        metric  = "${g.metric}ServerErrors"
        pattern = "[ts, level, w1=\"Request\", w2=\"completed:\", ${g.method}, ${g.path}, status=5*, duration, ...]"
      }
    },
    {
      for name, l in local.config_watch_latency : "${name}-slow" => {
        metric  = "${local.config_watch_route_groups[l.group].metric}SlowP${l.percentile}"
        pattern = "[ts, level, w1=\"Request\", w2=\"completed:\", ${local.config_watch_route_groups[l.group].method}, ${local.config_watch_route_groups[l.group].path}, status, duration=%${local.config_watch_at_least[name]}%, ...]"
      }
    },
  )

  config_watch_git_reads_pattern = "{ $.kortix_metric = \"config_git_reads\" && $.reads >= 0 }"

  config_watch_error_prefixes = {
    config-releases = {
      metric    = "ConfigReleasesErrorLines"
      threshold = var.config_watch_error_lines_per_5m.config_releases
      # Two console.log lines carry no level: "pruned ..." (builder.ts) and
      # "base-move broadcast listening ..." (pg-broadcast.ts, once per process start).
      pattern = "\"[config-releases]\" -\"[INFO]\" -\"[DEBUG]\" -\"pruned\" -\"broadcast listening\""
      meaning = "config releases (the config a box receives)"
    }
    drives = {
      metric    = "DrivesErrorLines"
      threshold = var.config_watch_error_lines_per_5m.drives
      pattern   = "\"[drives]\" -\"[INFO]\" -\"[DEBUG]\""
      meaning   = "drives (config and files volumes)"
    }
    repo-sync = {
      metric    = "RepoSyncErrorLines"
      threshold = var.config_watch_error_lines_per_5m.repo_sync
      pattern   = "\"[repo-sync]\" -\"[INFO]\" -\"[DEBUG]\""
      meaning   = "GitHub sync (repo-sync)"
    }
  }
}

# The plan fails when the web service is renamed, instead of the CPU alarm
# watching a service that no longer exists.
data "aws_ecs_cluster" "config_watch_api" {
  provider     = aws.euc1
  cluster_name = "kortix-prod-euc1"
}

data "aws_ecs_service" "config_watch_api" {
  provider     = aws.euc1
  cluster_arn  = data.aws_ecs_cluster.config_watch_api.arn
  service_name = "kortix-prod-euc1"
}

resource "aws_cloudwatch_metric_alarm" "config_watch_api_cpu" {
  provider                  = aws.euc1
  alarm_name                = "${local.config_watch_prefix}-api-cpu-high"
  alarm_description         = "Config watch: the prod API web service used more than ${var.config_watch_api_cpu_percent} % CPU on average over its tasks for 5 minutes in a row. Look first at the git-reads alarm and for a workspace that reads config through git (watch.md, query git-reads-by-workspace). Notifies nobody."
  namespace                 = "AWS/ECS"
  metric_name               = "CPUUtilization"
  dimensions                = { ClusterName = data.aws_ecs_cluster.config_watch_api.cluster_name, ServiceName = data.aws_ecs_service.config_watch_api.service_name }
  statistic                 = "Average"
  period                    = 60
  evaluation_periods        = 5
  datapoints_to_alarm       = 5
  threshold                 = var.config_watch_api_cpu_percent
  comparison_operator       = "GreaterThanThreshold"
  treat_missing_data        = "missing"
  alarm_actions             = []
  ok_actions                = []
  insufficient_data_actions = []
  tags                      = local.config_watch_tags
}

resource "aws_cloudwatch_log_metric_filter" "config_watch_git_reads" {
  provider       = aws.euc1
  name           = "${local.config_watch_prefix}-git-reads"
  log_group_name = local.prod_outage_api_log_group
  pattern        = local.config_watch_git_reads_pattern
  # No default value: before the metric line exists the alarm shows
  # INSUFFICIENT_DATA, not a 0 that looks healthy.
  metric_transformation {
    name      = "GitReads"
    namespace = local.config_watch_namespace
    value     = "$.reads"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "config_watch_git_reads" {
  provider                  = aws.euc1
  alarm_name                = "${local.config_watch_prefix}-git-reads"
  alarm_description         = "Config watch: the prod API started more than ${var.config_watch_git_reads_per_5m} git reads on workspace stores in 5 minutes, summed over every workspace. A workspace on the config volume should read none for config. Find the workspace with watch.md, query git-reads by workspace. INSUFFICIENT_DATA = the API build in prod does not write the config_git_reads line yet. Notifies nobody."
  namespace                 = local.config_watch_namespace
  metric_name               = aws_cloudwatch_log_metric_filter.config_watch_git_reads.metric_transformation[0].name
  statistic                 = "Sum"
  period                    = 300
  evaluation_periods        = 1
  datapoints_to_alarm       = 1
  threshold                 = var.config_watch_git_reads_per_5m
  comparison_operator       = "GreaterThanThreshold"
  treat_missing_data        = "missing"
  alarm_actions             = []
  ok_actions                = []
  insufficient_data_actions = []
  tags                      = local.config_watch_tags
}

resource "aws_cloudwatch_log_metric_filter" "config_watch_requests" {
  provider       = aws.euc1
  for_each       = local.config_watch_request_filters
  name           = "${local.config_watch_prefix}-${each.key}"
  log_group_name = local.prod_outage_api_log_group
  pattern        = each.value.pattern
  metric_transformation {
    name          = each.value.metric
    namespace     = local.config_watch_namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "config_watch_5xx_rate" {
  provider                  = aws.euc1
  for_each                  = local.config_watch_route_groups
  alarm_name                = "${local.config_watch_prefix}-${each.key}-5xx-rate"
  alarm_description         = "Config watch: more than ${var.config_watch_5xx_percent} % of the prod API's ${each.value.label} answered 5xx over 5 minutes (at least ${each.value.min_requests} requests). watch.md, query ${each.key}-routes, names the route. Notifies nobody."
  evaluation_periods        = 1
  datapoints_to_alarm       = 1
  threshold                 = var.config_watch_5xx_percent
  comparison_operator       = "GreaterThanThreshold"
  treat_missing_data        = "notBreaching"
  alarm_actions             = []
  ok_actions                = []
  insufficient_data_actions = []
  tags                      = local.config_watch_tags

  metric_query {
    id          = "rate"
    expression  = "IF(req >= ${each.value.min_requests}, 100 * err / req, 0)"
    label       = "${each.value.metric} 5xx %"
    return_data = true
  }
  metric_query {
    id = "req"
    metric {
      namespace   = local.config_watch_namespace
      metric_name = aws_cloudwatch_log_metric_filter.config_watch_requests["${each.key}-requests"].metric_transformation[0].name
      period      = 300
      stat        = "Sum"
    }
  }
  metric_query {
    id = "err"
    metric {
      namespace   = local.config_watch_namespace
      metric_name = aws_cloudwatch_log_metric_filter.config_watch_requests["${each.key}-server-errors"].metric_transformation[0].name
      period      = 300
      stat        = "Sum"
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "config_watch_latency" {
  provider                  = aws.euc1
  for_each                  = local.config_watch_latency
  alarm_name                = "${local.config_watch_prefix}-${each.value.group}-latency-p${each.value.percentile}"
  alarm_description         = "Config watch: the p${each.value.percentile} latency of the prod API's ${local.config_watch_route_groups[each.value.group].label} was ${each.value.seconds} s or more for 10 minutes: more than ${100 - each.value.percentile} % of the requests took at least ${each.value.seconds} s in two 5-minute periods in a row (at least ${local.config_watch_route_groups[each.value.group].min_requests} requests each). watch.md, query ${each.value.group}-routes, names the route. Notifies nobody."
  evaluation_periods        = 2
  datapoints_to_alarm       = 2
  threshold                 = 100 - each.value.percentile
  comparison_operator       = "GreaterThanThreshold"
  treat_missing_data        = "notBreaching"
  alarm_actions             = []
  ok_actions                = []
  insufficient_data_actions = []
  tags                      = local.config_watch_tags

  metric_query {
    id          = "slow"
    expression  = "IF(req >= ${local.config_watch_route_groups[each.value.group].min_requests}, 100 * atleast / req, 0)"
    label       = "${local.config_watch_route_groups[each.value.group].metric} requests at least ${each.value.seconds} s, %"
    return_data = true
  }
  metric_query {
    id = "req"
    metric {
      namespace   = local.config_watch_namespace
      metric_name = aws_cloudwatch_log_metric_filter.config_watch_requests["${each.value.group}-requests"].metric_transformation[0].name
      period      = 300
      stat        = "Sum"
    }
  }
  metric_query {
    id = "atleast"
    metric {
      namespace   = local.config_watch_namespace
      metric_name = aws_cloudwatch_log_metric_filter.config_watch_requests["${each.key}-slow"].metric_transformation[0].name
      period      = 300
      stat        = "Sum"
    }
  }
}

resource "aws_cloudwatch_log_metric_filter" "config_watch_error_lines" {
  provider       = aws.euc1
  for_each       = local.config_watch_error_prefixes
  name           = "${local.config_watch_prefix}-${each.key}-errors"
  log_group_name = local.prod_outage_api_log_group
  pattern        = each.value.pattern
  metric_transformation {
    name          = each.value.metric
    namespace     = local.config_watch_namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "config_watch_error_lines" {
  provider                  = aws.euc1
  for_each                  = local.config_watch_error_prefixes
  alarm_name                = "${local.config_watch_prefix}-${each.key}-errors"
  alarm_description         = "Config watch: more than ${each.value.threshold} warn or error lines from ${each.value.meaning} in 5 minutes on the prod API. watch.md, query error-lines, lists the messages. Notifies nobody."
  namespace                 = local.config_watch_namespace
  metric_name               = aws_cloudwatch_log_metric_filter.config_watch_error_lines[each.key].metric_transformation[0].name
  statistic                 = "Sum"
  period                    = 300
  evaluation_periods        = 1
  datapoints_to_alarm       = 1
  threshold                 = each.value.threshold
  comparison_operator       = "GreaterThanThreshold"
  treat_missing_data        = "notBreaching"
  alarm_actions             = []
  ok_actions                = []
  insufficient_data_actions = []
  tags                      = local.config_watch_tags
}
