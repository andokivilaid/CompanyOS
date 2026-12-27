# Kortix A/B experiments, as code (EU Cloud project 334925).
#
# One multivariate flag per experiment, keyed `control` plus the test arms,
# and one `posthog_experiment` on it. The web reads the arm through
# `useExperimentVariant` (apps/web/src/lib/analytics/experiments.ts), whose
# `EXPERIMENTS` map names the same flag keys. Reading the arm sends
# `$feature_flag_called`: that is the exposure every metric counts from.
#
# `status` drives the lifecycle, forward only: `draft` → `running` → `paused`
# → `stopped`. Launch = the flag's `active = true` and the experiment's
# `running`, in one apply, only after the code that reads the flag is live on
# kortix.com. An inactive flag gives everyone control.

locals {
  # A Stripe signup trial that started: the card went in on Checkout.
  trial_started = {
    kind       = "EventsNode"
    event      = "subscription_activated"
    name       = "subscription_activated"
    properties = [{ key = "signup_trial", value = ["true"], operator = "exact", type = "event" }]
  }
  trial_checkout = {
    kind       = "EventsNode"
    event      = "checkout_started"
    name       = "checkout_started"
    properties = [{ key = "kind", value = ["signup_trial"], operator = "exact", type = "event" }]
  }
  # The same trial, ended before a first payment.
  trial_cancelled = {
    kind  = "EventsNode"
    event = "subscription_cancelled"
    name  = "subscription_cancelled"
    properties = [
      { key = "signup_trial", value = ["true"], operator = "exact", type = "event" },
      { key = "paid", value = ["false"], operator = "exact", type = "event" },
    ]
  }
  prompt_sent = { kind = "EventsNode", event = "prompt_sent", name = "prompt_sent" }
}

resource "posthog_feature_flag" "signup_workspace_name_step" {
  key = "signup-workspace-name-step"
  # Off since 2026-12-21, together with the experiment's `stopped`: everyone gets control.
  active = false
  name   = "Experiment: ask for the workspace name right before the signup-trial card (web setup wizard, `name` step)."
  filters = jsonencode({
    multivariate = { variants = [
      { key = "control", name = "Setup as before", rollout_percentage = 50 },
      { key = "name_step", name = "Name step before the card", rollout_percentage = 50 },
    ] }
    groups = [{ properties = [], rollout_percentage = 100 }]
  })
  tags = local.tags
}

resource "posthog_experiment" "signup_workspace_name_step" {
  name             = "Workspace name step before the card"
  description      = "Does asking a new person to name their workspace, on the last setup step before the signup-trial Checkout, change how many add a card? control: the setup as before. name_step: one more step, an empty name field with the auto name as its hint, Skip keeps it. Exposure: the setup reads the flag (sign-up questions, setup wizard), web only."
  feature_flag_key = posthog_feature_flag.signup_workspace_name_step.key

  metrics = jsonencode([
    {
      kind        = "ExperimentMetric"
      metric_type = "funnel"
      name        = "Card added: signup trial started"
      series      = [local.trial_started]
    },
  ])
  metrics_secondary = jsonencode([
    {
      kind        = "ExperimentMetric"
      metric_type = "funnel"
      name        = "Reached the trial Checkout"
      series      = [local.trial_checkout]
    },
    {
      kind        = "ExperimentMetric"
      metric_type = "funnel"
      name        = "Sent a first prompt"
      series      = [{ kind = "EventsNode", event = "prompt_sent", name = "prompt_sent" }]
    },
  ])
  # The project's test-account filter: production only, no Kortix staff.
  exposure_criteria = jsonencode({ filterTestAccounts = true })

  # Ran 2026-12-17 to 2026-12-21, stopped before it had enough people to read:
  # the setup stays as it was and the name step is gone from the code.
  status {
    state = "stopped"
    stopped {
      conclusion         = "stopped_early"
      conclusion_comment = "Stopped by decision, not by a result: the setup keeps control and the name step is removed."
    }
  }
}

resource "posthog_feature_flag" "signup_chat" {
  key = "signup-chat"
  # Not launched. Launch = `true` here and `running` below, in one apply.
  active = false
  name   = "Experiment: a new person's setup is one chat that starts the first job and ends on the signup-trial card (web)."
  filters = jsonencode({
    multivariate = { variants = [
      { key = "control", name = "Setup steps, then the card", rollout_percentage = 50 },
      { key = "chat", name = "Chat that starts the first job, with the card in it", rollout_percentage = 50 },
    ] }
    groups = [{ properties = [], rollout_percentage = 100 }]
  })
  tags = local.tags
}

resource "posthog_experiment" "signup_chat" {
  name             = "Setup as a chat, with the card in it"
  description      = "Does a setup that works on the person's first job while it asks its questions make more people add a card, and stay? control: two questions, the setup steps, then the hosted Checkout. chat: one chat that reads the company website, writes part one of a real document and ends on the card form. Exposure: the web reads the flag for a new person with no workspace. Every metric counts from all exposed people, so a later step never flatters the arm that lost more people before it. Do not compare checkout_started: the chat opens its Checkout without a click."
  feature_flag_key = posthog_feature_flag.signup_chat.key

  metrics = jsonencode([
    {
      kind        = "ExperimentMetric"
      metric_type = "funnel"
      name        = "Card added: signup trial started"
      goal        = "increase"
      series      = [local.trial_started]
    },
  ])
  metrics_secondary = jsonencode([
    {
      kind        = "ExperimentMetric"
      metric_type = "funnel"
      name        = "First payment: trial became a paid plan"
      goal        = "increase"
      series      = [{ kind = "EventsNode", event = "trial_converted", name = "trial_converted" }]
    },
    {
      kind                   = "ExperimentMetric"
      metric_type            = "retention"
      name                   = "Came back: a prompt on day 1 to 7"
      goal                   = "increase"
      start_event            = { kind = "ExperimentExposureNode" }
      completion_event       = local.prompt_sent
      retention_window_start = 1
      retention_window_end   = 7
      retention_window_unit  = "day"
      start_handling         = "first_seen"
    },
    {
      kind                   = "ExperimentMetric"
      metric_type            = "mean"
      name                   = "Prompts per person in 7 days"
      goal                   = "increase"
      source                 = local.prompt_sent
      conversion_window      = 7
      conversion_window_unit = "day"
      # One very busy person must not decide the arm.
      upper_bound_percentile = 0.99
    },
    {
      kind        = "ExperimentMetric"
      metric_type = "mean"
      name        = "Stickiness: days with a prompt in 7 days"
      goal        = "increase"
      source = merge(local.prompt_sent, {
        math       = "hogql"
        math_hogql = "count(distinct toDate(timestamp))"
      })
      conversion_window      = 7
      conversion_window_unit = "day"
    },
    {
      kind        = "ExperimentMetric"
      metric_type = "ratio"
      name        = "Guardrail: trials cancelled, of trials started"
      goal        = "decrease"
      numerator   = local.trial_cancelled
      denominator = local.trial_started
    },
  ])
  # The project's test-account filter: production only, no Kortix staff.
  exposure_criteria = jsonencode({ filterTestAccounts = true })

  status {
    state = "draft"
  }
}
