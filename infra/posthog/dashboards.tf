# Kortix product-analytics dashboards, as code (EU Cloud project 334925).
#
# Every insight is a PostHog query node (InsightVizNode -> TrendsQuery /
# FunnelsQuery / RetentionQuery / StickinessQuery / LifecycleQuery). Event and
# property names are the server-side contract in
# apps/api/src/shared/product-analytics.ts, the mobile app's closed list in
# apps/mobile/lib/analytics/config.ts, plus PostHog's own $pageview and $screen.
# Change an event there, change the insight here, in the same PR.
#
# Every query sets filterTestAccounts: the project's test-account filter keeps
# only environment=production and drops Kortix staff and bots.
#
# Layout: one markdown intro tile on top, then insights two per row.

locals {
  last_7d  = { date_from = "-7d" }
  last_30d = { date_from = "-30d" }
  last_90d = { date_from = "-90d" }
  # Distinct workspaces: a usage summary is one event per workspace and day.
  workspaces = "count(distinct properties.project_id)"
  # Who made a trigger: the manifest sync has no actor.
  actor_or_manifest = "if(properties.via = 'manifest', 'kortix.yaml', properties.actor)"
  # A completed turn that worked. Failed turns (no model, plan refusal) also fire turn_completed.
  turn_ok = {
    kind       = "EventsNode"
    event      = "turn_completed"
    name       = "turn_completed"
    properties = [{ key = "status", value = ["ok"], operator = "exact", type = "event" }]
  }
  # screen_ready measured from the browser's navigation start (a full page load).
  screen_load = [{ key = "navigation", value = ["load"], operator = "exact", type = "event" }]
  # The signup trial's card on Checkout ("card connected") is a subscription_activated
  # with signup_trial = true: no money yet. trial_converted is its first charge.
  card_trial     = [{ key = "signup_trial", value = ["true"], operator = "exact", type = "event" }]
  not_card_trial = [{ key = "signup_trial", value = ["true"], operator = "is_not", type = "event" }]
  # Funnel steps carry no math; the trend series add math = "total".
  card_connected_step = {
    kind        = "EventsNode"
    event       = "subscription_activated"
    name        = "subscription_activated"
    custom_name = "Card connected"
    properties  = local.card_trial
  }
  trial_converted_step = { kind = "EventsNode", event = "trial_converted", name = "trial_converted", custom_name = "First charge after the trial" }
  card_connected       = merge(local.card_connected_step, { math = "total" })
  trial_converted      = merge(local.trial_converted_step, { math = "total" })
  trial_lost = {
    kind        = "EventsNode"
    event       = "subscription_cancelled"
    name        = "subscription_cancelled"
    custom_name = "Trial ended unpaid"
    math        = "total"
    properties = [
      { key = "signup_trial", value = ["true"], operator = "exact", type = "event" },
      { key = "paid", value = ["false"], operator = "exact", type = "event" },
    ]
  }
  # A trial's first charge that failed (the bank declined, or Stripe blocked the card). attempt = 1 counts each trial once; Stripe retries up to 3 more times.
  trial_charge_declined = {
    kind        = "EventsNode"
    event       = "payment_failed"
    name        = "payment_failed"
    custom_name = "First charge declined"
    math        = "total"
    properties = [
      { key = "trial_charge", value = ["true"], operator = "exact", type = "event" },
      { key = "attempt", value = ["1"], operator = "exact", type = "event" },
    ]
  }
  tags = ["kortix", "terraform"]
  # The steps of reply_started and session_started, in the order they happen (apps/api/src/projects/speed/session-timings.ts).
  prompt_steps = ["client_send_ms", "queue_ms", "sandbox_wait_ms", "handoff_ms", "box_queue_ms", "box_prep_ms", "gateway_prep_ms", "model_first_byte_ms", "box_model_wait_ms", "first_output_ms", "network_and_render_ms"]
  boot_steps   = ["row_ms", "image_ms", "volume_open_ms", "platinum_ms", "platinum_vm_ms", "rows_ms", "box_until_daemon_ms", "box_daemon_start_ms", "box_config_ms", "box_runtime_start_ms", "box_ready_ms", "ready_seen_ms"]
  # A scroll story page, /stories/<slug>, with or without a locale prefix. Not the /stories index.
  story_page = [{ key = "$pathname", value = "^/([a-z]{2}/)?stories/[a-z0-9-]+/?$", operator = "regex", type = "event" }]
  # A button on a story or on the index: source story-<slug>-bar|end or stories-bar.
  story_button = [{ key = "source", value = "^stor(y|ies)-", operator = "regex", type = "event" }]
  story_progress = { for p in [25, 50, 75, 100] : p => {
    kind        = "EventsNode"
    event       = "story_progress"
    name        = "story_progress"
    custom_name = p == 100 ? "Last frame (100%)" : "${p}%"
    properties  = [{ key = "percent", value = [tostring(p)], operator = "exact", type = "event" }]
  } }

  dashboards = {
    activation = {
      name        = "Kortix · Activation"
      description = "Do new users reach a completed agent turn, and how fast?"
      intro       = "## Activation\nSelf-serve: signup → project → model provider (optional) → session → prompt → completed turn, inside 24h. Invited people join a workspace someone else made, so they have their own funnel. A completed turn means `status = ok`. Time to first prompt is the number to move."
      insights = [
        {
          key         = "funnel"
          name        = "Activation funnel, self-serve (24h)"
          description = "user_signed_up (invited ≠ true) → project_created → provider_configured (optional: the Free plan needs one, a paid plan does not) → session_created → prompt_sent → turn_completed (status ok), within 24h."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                {
                  kind  = "EventsNode"
                  event = "user_signed_up"
                  name  = "user_signed_up"
                  # is_not keeps sign-ups from before the property existed.
                  properties = [{ key = "invited", value = ["true"], operator = "is_not", type = "event" }]
                },
                { kind = "EventsNode", event = "project_created", name = "project_created" },
                { kind = "EventsNode", event = "provider_configured", name = "provider_configured", optionalInFunnel = true },
                { kind = "EventsNode", event = "session_created", name = "session_created" },
                { kind = "EventsNode", event = "prompt_sent", name = "prompt_sent" },
                local.turn_ok,
              ]
              funnelsFilter = {
                funnelVizType            = "steps"
                funnelWindowInterval     = 24
                funnelWindowIntervalUnit = "hour"
              }
            }
          }
        },
        {
          key         = "funnel_invited"
          name        = "Activation funnel, invited (24h)"
          description = "member_joined (a person joins a workspace someone else made: invite, auto-claim, direct add, project invite, access request) → session_created → prompt_sent → turn_completed (status ok), within 24h."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "member_joined", name = "member_joined" },
                { kind = "EventsNode", event = "session_created", name = "session_created" },
                { kind = "EventsNode", event = "prompt_sent", name = "prompt_sent" },
                local.turn_ok,
              ]
              funnelsFilter = {
                funnelVizType            = "steps"
                funnelWindowInterval     = 24
                funnelWindowIntervalUnit = "hour"
              }
            }
          }
        },
        {
          key         = "signups_by_kind"
          name        = "Signups per day, invited vs self-serve"
          description = "user_signed_up broken down by invited (true = an invitation to the email was open at sign-up; empty = before the property existed)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "user_signed_up", name = "user_signed_up", math = "total" }]
              breakdownFilter    = { breakdown = "invited", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "time_to_first_prompt"
          name        = "Time to first prompt"
          description = "Median time from user_signed_up to the first prompt_sent (7-day window)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "user_signed_up", name = "user_signed_up" },
                { kind = "EventsNode", event = "prompt_sent", name = "prompt_sent" },
              ]
              funnelsFilter = {
                funnelVizType            = "time_to_convert"
                funnelWindowInterval     = 7
                funnelWindowIntervalUnit = "day"
                funnelFromStep           = 0
                funnelToStep             = 1
              }
            }
          }
        },
        {
          key         = "signups_by_method"
          name        = "Signups per day by method"
          description = "user_signed_up broken down by method (password, magic link, google, github, …)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "user_signed_up", name = "user_signed_up", math = "total" }]
              breakdownFilter    = { breakdown = "method", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "signups_by_app"
          name        = "Signups per day by app"
          description = "user_signed_up by source: the app the new person first called the API from (web, desktop, mobile, cli). Set since 2026-11-30; earlier signups show as none."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "user_signed_up", name = "user_signed_up", math = "total" }]
              breakdownFilter    = { breakdown = "source", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "mobile_sign_ins"
          name        = "Mobile sign-ins: let in vs turned away"
          description = "auth_completed on iOS and Android, and auth_rejected: a new person who signed in with Apple or Google on the phone and was signed out, because mobile is login-only. By method."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                {
                  kind       = "EventsNode"
                  event      = "auth_completed"
                  name       = "auth_completed"
                  math       = "total"
                  properties = [{ key = "platform", value = ["ios", "android"], operator = "exact", type = "event" }]
                },
                { kind = "EventsNode", event = "auth_rejected", name = "auth_rejected", math = "total" },
              ]
              breakdownFilter = { breakdown = "method", breakdown_type = "event" }
              trendsFilter    = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "signups_30d"
          name        = "Signups (30 days)"
          description = "Total user_signed_up in the last 30 days."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "user_signed_up", name = "user_signed_up", math = "total" }]
              trendsFilter       = { display = "BoldNumber" }
            }
          }
        },
        {
          key         = "projects_by_source"
          name        = "Projects created by origin"
          description = "project_created broken down by origin (blank, template, marketplace, github_import)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "project_created", name = "project_created", math = "total" }]
              breakdownFilter    = { breakdown = "origin", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "first_turn_rate"
          name        = "Signup → completed turn (7 days)"
          description = "Share of signups that reach a turn_completed with status ok within 7 days."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              series = [
                { kind = "EventsNode", event = "user_signed_up", name = "user_signed_up" },
                local.turn_ok,
              ]
              funnelsFilter = {
                funnelVizType            = "steps"
                funnelWindowInterval     = 7
                funnelWindowIntervalUnit = "day"
              }
            }
          }
        },
      ]
    }

    setup = {
      name        = "Kortix · Setup"
      description = "Does the setup prompt (/setup.md) end in working loops, how fast, and where does it stop?"
      intro       = "## Setup prompt\nA person copies the prompt (`setup_prompt_copied`, Loopmaxxing), their coding agent follows /setup.md, and the CLI reports each step: `kortix plan` (setup_started), `templates add` (setup_template_added), each `kortix onboard` (setup_onboard_run) and the first green doctor (setup_ready). One setup run = one `setup_id`; `agent` is the coding agent that ran it. The first real run is the first `trigger_fired`. Copies and setups are two separate numbers: a copy on loopmaxxing.sh is an anonymous visitor, and the setup reports as the signed-in person, so PostHog cannot join them.\nThe general-purpose prompt on kortix.com has its own two events: `agent_setup_cta_clicked` (the homepage's \"Set up with your coding agent\" opened) and `agent_setup_prompt_copied` (the prompt reached the clipboard), each with `source` (homepage, docs), `page_path` and `prompt_version`."
      insights = [
        {
          key         = "copies_7d"
          name        = "Prompt copies (7 days)"
          description = "setup_prompt_copied in the last 7 days, against the 7 days before. Anonymous visitors on loopmaxxing.sh: compare with setups started, never join them."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_7d
              series             = [{ kind = "EventsNode", event = "setup_prompt_copied", name = "setup_prompt_copied", math = "total" }]
              compareFilter      = { compare = true }
              trendsFilter       = { display = "BoldNumber" }
            }
          }
        },
        {
          key         = "started_7d"
          name        = "Setups started (7 days)"
          description = "setup_started in the last 7 days (one per setup run), against the 7 days before. From a coding agent on a computer or from the Kortix agent in a session."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_7d
              series             = [{ kind = "EventsNode", event = "setup_started", name = "setup_started", math = "total" }]
              compareFilter      = { compare = true }
              trendsFilter       = { display = "BoldNumber" }
            }
          }
        },
        {
          key         = "runs_funnel"
          name        = "Setup runs: started → template → onboard green → ready (7 days)"
          description = "Counted per setup run (setup_id), not per person. The template step is optional: a setup can write its own loops. Onboard green = setup_onboard_run with exit_code 0."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "setup_started", name = "setup_started" },
                { kind = "EventsNode", event = "setup_template_added", name = "setup_template_added", optionalInFunnel = true },
                {
                  kind        = "EventsNode"
                  event       = "setup_onboard_run"
                  name        = "setup_onboard_run"
                  custom_name = "onboard green"
                  properties  = [{ key = "exit_code", value = ["0"], operator = "exact", type = "event" }]
                },
                { kind = "EventsNode", event = "setup_ready", name = "setup_ready" },
              ]
              funnelsFilter = {
                funnelVizType            = "steps"
                funnelAggregateByHogQL   = "properties.setup_id"
                funnelWindowInterval     = 7
                funnelWindowIntervalUnit = "day"
              }
            }
          }
        },
        {
          key         = "runs_funnel_by_agent"
          name        = "Setup runs by coding agent (7 days)"
          description = "The same funnel, broken down by agent: claude_code, codex, cursor, gemini, opencode, copilot, kortix (the Kortix agent in a session a person started), other, none (a person in a terminal)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "setup_started", name = "setup_started" },
                {
                  kind        = "EventsNode"
                  event       = "setup_onboard_run"
                  name        = "setup_onboard_run"
                  custom_name = "onboard green"
                  properties  = [{ key = "exit_code", value = ["0"], operator = "exact", type = "event" }]
                },
                { kind = "EventsNode", event = "setup_ready", name = "setup_ready" },
              ]
              breakdownFilter = { breakdown = "agent", breakdown_type = "event" }
              funnelsFilter = {
                funnelVizType            = "steps"
                funnelAggregateByHogQL   = "properties.setup_id"
                funnelWindowInterval     = 7
                funnelWindowIntervalUnit = "day"
              }
            }
          }
        },
        {
          key         = "people_funnel"
          name        = "Setup started → ready → first real run, per person (7 days)"
          description = "Per person: the person whose CLI started the setup (for the Kortix agent, the person who started the session). The first real run is the account's first trigger_fired."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "setup_started", name = "setup_started" },
                { kind = "EventsNode", event = "setup_ready", name = "setup_ready" },
                { kind = "EventsNode", event = "trigger_fired", name = "trigger_fired" },
              ]
              funnelsFilter = {
                funnelVizType            = "steps"
                funnelWindowInterval     = 7
                funnelWindowIntervalUnit = "day"
              }
            }
          }
        },
        {
          key         = "copies"
          name        = "Prompt copies per day, by template"
          description = "setup_prompt_copied per day. template = the template the prompt names, none = the general prompt."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "setup_prompt_copied", name = "setup_prompt_copied", math = "total" }]
              breakdownFilter    = { breakdown = "template", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "agent_setup_by_source"
          name        = "Coding-agent setup: clicks and copies by source (30 days)"
          description = "agent_setup_cta_clicked and agent_setup_prompt_copied on kortix.com (homepage, docs), production only: events and unique visitors. A visitor is a distinct id; without cookie consent it lasts one page view, so visitors is an upper bound. HogQL ignores the test-account filter: staff are counted."
          query = {
            kind = "DataTableNode"
            source = {
              kind  = "HogQLQuery"
              query = "SELECT event, properties.source AS source, count() AS events, count(DISTINCT distinct_id) AS visitors FROM events WHERE event IN ('agent_setup_cta_clicked', 'agent_setup_prompt_copied') AND properties.environment = 'production' AND timestamp >= now() - INTERVAL 30 DAY GROUP BY event, source ORDER BY event, source"
            }
          }
        },
        {
          key         = "agent_setup_per_day"
          name        = "Coding-agent setup per day, by source"
          description = "agent_setup_cta_clicked (homepage dialog opened) and agent_setup_prompt_copied (clipboard write succeeded) per day, by source."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = "agent_setup_cta_clicked", name = "agent_setup_cta_clicked", math = "total" },
                { kind = "EventsNode", event = "agent_setup_prompt_copied", name = "agent_setup_prompt_copied", math = "total" },
              ]
              breakdownFilter = { breakdown = "source", breakdown_type = "event" }
              trendsFilter    = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "started_by_agent"
          name        = "Setups started per day, by coding agent"
          description = "setup_started per day (one per setup run), broken down by agent."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "setup_started", name = "setup_started", math = "total" }]
              breakdownFilter    = { breakdown = "agent", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "time_to_ready"
          name        = "Minutes from start to ready, median / p90"
          description = "setup_ready.minutes_since_start per week: kortix plan to the first green doctor."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series = [
                { kind = "EventsNode", event = "setup_ready", name = "setup_ready", math = "median", math_property = "minutes_since_start", custom_name = "median" },
                { kind = "EventsNode", event = "setup_ready", name = "setup_ready", math = "p90", math_property = "minutes_since_start", custom_name = "p90" },
              ]
            }
          }
        },
        {
          key         = "onboard_exit"
          name        = "Onboard runs by exit code"
          description = "setup_onboard_run per day. 0 = done and green, 4 = the person still has steps on the setup page, 1 = a phase failed."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "setup_onboard_run", name = "setup_onboard_run", math = "total" }]
              breakdownFilter    = { breakdown = "exit_code", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "onboard_stops"
          name        = "Where onboard stops: phases that wait or fail"
          description = "setup_onboard_run events whose phase_<name> is waiting_on_person or failed, one series per phase, last 30 days."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "week"
              series = [for phase in ["ship", "secrets", "webhooks", "slack", "connectors", "sandbox", "doctor"] : {
                kind        = "EventsNode"
                event       = "setup_onboard_run"
                name        = "setup_onboard_run"
                custom_name = phase
                math        = "total"
                properties  = [{ key = "phase_${phase}", value = ["waiting_on_person", "failed"], operator = "exact", type = "event" }]
              }]
              trendsFilter = { display = "ActionsBarValue" }
            }
          }
        },
      ]
    }

    engagement = {
      name        = "Kortix · Engagement"
      description = "How many people use Kortix, how often, and do they come back?"
      intro       = "## Engagement\nTwo definitions side by side: *logged-in active* (any event) and *productive active* (prompt_sent). Retention and stickiness use prompt_sent."
      insights = [
        {
          key         = "active_users_any"
          name        = "DAU / WAU / MAU — any event"
          description = "Unique users with any event, daily / rolling 7-day / rolling 30-day."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = null, name = "All events", math = "dau", custom_name = "DAU" },
                { kind = "EventsNode", event = null, name = "All events", math = "weekly_active", custom_name = "WAU" },
                { kind = "EventsNode", event = null, name = "All events", math = "monthly_active", custom_name = "MAU" },
              ]
              trendsFilter = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "active_users_prompt"
          name        = "DAU / WAU / MAU — prompt_sent"
          description = "Unique users who sent at least one prompt, daily / rolling 7-day / rolling 30-day."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = "prompt_sent", name = "prompt_sent", math = "dau", custom_name = "DAU" },
                { kind = "EventsNode", event = "prompt_sent", name = "prompt_sent", math = "weekly_active", custom_name = "WAU" },
                { kind = "EventsNode", event = "prompt_sent", name = "prompt_sent", math = "monthly_active", custom_name = "MAU" },
              ]
              trendsFilter = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "retention_weekly"
          name        = "Weekly retention (prompt_sent)"
          description = "Users whose first prompt was in week N and who prompted again in later weeks."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "RetentionQuery"
              filterTestAccounts = true
              dateRange          = { date_from = "-8w" }
              retentionFilter = {
                retentionType   = "retention_first_time"
                period          = "Week"
                totalIntervals  = 8
                targetEntity    = { id = "prompt_sent", type = "events", name = "prompt_sent" }
                returningEntity = { id = "prompt_sent", type = "events", name = "prompt_sent" }
              }
            }
          }
        },
        {
          key         = "stickiness_prompt"
          name        = "Stickiness (prompt_sent)"
          description = "How many distinct days per month users send prompts."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "StickinessQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "prompt_sent", name = "prompt_sent" }]
            }
          }
        },
        {
          key         = "prompts_per_user_week"
          name        = "Prompts per active user per week"
          description = "Average prompt_sent per user who prompted that week."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series             = [{ kind = "EventsNode", event = "prompt_sent", name = "prompt_sent", math = "avg_count_per_actor" }]
              trendsFilter       = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "surface_mix"
          name        = "Prompts by surface"
          description = "prompt_sent broken down by source (web, desktop, mobile, cli, agent, api_key, …). Desktop counts apart since 2026-11-30."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "prompt_sent", name = "prompt_sent", math = "total" }]
              breakdownFilter    = { breakdown = "source", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsPie" }
            }
          }
        },
        {
          key         = "active_by_app"
          name        = "Weekly active people by app"
          description = "Unique people per week with an event from the web, desktop or mobile app, by platform (web, desktop, ios, android). API events carry no platform and are left out."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series = [{
                kind       = "EventsNode"
                event      = null
                name       = "All events"
                math       = "dau"
                properties = [{ key = "platform", value = "is_set", operator = "is_set", type = "event" }]
              }]
              breakdownFilter = { breakdown = "platform", breakdown_type = "event" }
              trendsFilter    = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "lifecycle_prompt"
          name        = "Lifecycle (prompt_sent, weekly)"
          description = "New, returning, resurrecting and dormant prompting users per week."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "LifecycleQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series             = [{ kind = "EventsNode", event = "prompt_sent", name = "prompt_sent" }]
            }
          }
        },
        {
          key         = "pageviews"
          name        = "Page views per day"
          description = "PostHog $pageview, all routes."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "$pageview", name = "$pageview", math = "total" }]
              trendsFilter       = { display = "ActionsLineGraph" }
            }
          }
        },
      ]
    }

    providers_models = {
      name        = "Kortix · Providers & models"
      description = "Which LLM providers people connect, whether the keys work, and which models they prompt."
      intro       = "## Providers & models\nprovider_configured / provider_verified come from project secrets and the gateway key check; the model is a property on every prompt_sent."
      insights = [
        {
          key         = "provider_configured"
          name        = "Providers configured"
          description = "provider_configured broken down by provider (anthropic, openai, openrouter, bedrock, groq, opencode)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "provider_configured", name = "provider_configured", math = "total" }]
              breakdownFilter    = { breakdown = "provider", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "provider_method"
          name        = "Provider setup method"
          description = "provider_configured by method (api_key vs oauth)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "provider_configured", name = "provider_configured", math = "total" }]
              breakdownFilter    = { breakdown = "method", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsPie" }
            }
          }
        },
        {
          key         = "provider_verified"
          name        = "Provider key checks by state"
          description = "provider_verified by state (verified, invalid, not_connected, unknown)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "provider_verified", name = "provider_verified", math = "total" }]
              breakdownFilter    = { breakdown = "state", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsPie" }
            }
          }
        },
        {
          key         = "prompts_by_model"
          name        = "Prompts by model"
          description = "prompt_sent broken down by model."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "prompt_sent", name = "prompt_sent", math = "total" }]
              breakdownFilter    = { breakdown = "model", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "users_by_model"
          name        = "Unique users by model"
          description = "Daily unique users sending prompts, broken down by model."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "prompt_sent", name = "prompt_sent", math = "dau" }]
              breakdownFilter    = { breakdown = "model", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "model_changed"
          name        = "Model switches"
          description = "model_changed per day, broken down by the model switched to."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "model_changed", name = "model_changed", math = "total" }]
              breakdownFilter    = { breakdown = "to", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
      ]
    }

    sessions = {
      name        = "Kortix · Sessions"
      description = "Sandbox boots, boot latency, how long sessions stay active, and turn outcomes."
      intro       = "## Sessions\nsession_started fires once per boot (first open, wake after sleep, restart), so it counts boots, not sessions; session_created counts sessions. boot_ms is measured at /start; active_ms is stamped when a session stops (user, idle reaper, restart). Turn outcomes come from turn_completed.status."
      insights = [
        {
          key         = "started_by_provider"
          name        = "Sandbox boots by provider"
          description = "session_started per day, broken down by provider. One event per boot: first open, wake after sleep, restart."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "session_started", name = "session_started", math = "total" }]
              breakdownFilter    = { breakdown = "provider", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "boot_ms"
          name        = "Boot time median / p90 (ms)"
          description = "session_started.boot_ms percentiles per day (PostHog offers median, p75, p90, p99 — no p50/p95)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = "session_started", name = "session_started", math = "median", math_property = "boot_ms", custom_name = "median" },
                { kind = "EventsNode", event = "session_started", name = "session_started", math = "p90", math_property = "boot_ms", custom_name = "p90" },
              ]
              trendsFilter = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "active_ms"
          name        = "Average session active time by stop reason (ms)"
          description = "avg(session_stopped.active_ms) per day, broken down by reason (user, idle, restart)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "session_stopped", name = "session_stopped", math = "avg", math_property = "active_ms" }]
              breakdownFilter    = { breakdown = "reason", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "turn_status"
          name        = "Turn outcomes"
          description = "turn_completed by status (ok, error, aborted)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "turn_completed", name = "turn_completed", math = "total" }]
              breakdownFilter    = { breakdown = "status", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "turn_error_rate"
          name        = "Turn error rate (%)"
          description = "turn_completed with status=error divided by all turn_completed, per day."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                {
                  kind       = "EventsNode"
                  event      = "turn_completed"
                  name       = "turn_completed"
                  math       = "total"
                  properties = [{ key = "status", value = ["error"], operator = "exact", type = "event" }]
                },
                { kind = "EventsNode", event = "turn_completed", name = "turn_completed", math = "total" },
              ]
              trendsFilter = { display = "ActionsLineGraph", formula = "A/B*100" }
            }
          }
        },
        {
          key         = "turns_per_session"
          name        = "Turns per session (weekly)"
          description = "turn_completed divided by session_created, per week."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series = [
                { kind = "EventsNode", event = "turn_completed", name = "turn_completed", math = "total" },
                { kind = "EventsNode", event = "session_created", name = "session_created", math = "total" },
              ]
              trendsFilter = { display = "ActionsLineGraph", formula = "A/B" }
            }
          }
        },
        {
          key         = "stops_by_reason"
          name        = "Session stops by reason"
          description = "session_stopped per day by reason."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "session_stopped", name = "session_stopped", math = "total" }]
              breakdownFilter    = { breakdown = "reason", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
      ]
    }

    session_speed = {
      name        = "Kortix · Session speed"
      description = "Where the wait goes: each prompt from Send to the reply's first output, and each boot, step by step."
      intro       = "## Session speed\nEvery prompt and every boot has a speed record in Postgres (`kortix.session_timings`); PostHog gets one event per record, once it is complete. `reply_started` (one per prompt to a person's session): queue_ms → sandbox_wait_ms → handoff_ms → box_queue_ms → box_prep_ms → box_model_wait_ms (gateway_prep_ms + model_first_byte_ms at the gateway) → first_output_ms; server_first_output_ms is their sum. The web and desktop apps add client_send_ms, client_post_ms and client_visible_ms (Send → first content on screen); network_and_render_ms is what the other steps do not explain. `session_started` (one per boot a person opened): row_ms, image_ms, volume_open_ms, platinum_ms (platinum_vm_ms inside), rows_ms, box_until_daemon_ms, box_daemon_start_ms, box_config_ms, box_runtime_start_ms, box_ready_ms, ready_seen_ms. p75 is the number to move."
      insights = [
        {
          key         = "visible"
          name        = "Send → first content on screen, p75 / p90 (ms, web and desktop)"
          description = "reply_started.client_visible_ms percentiles per day: the wait a person sees, measured in their browser."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [for pct in ["p75", "p90"] : {
                kind = "EventsNode", event = "reply_started", name = "reply_started", custom_name = pct, math = pct, math_property = "client_visible_ms"
              }]
              trendsFilter = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "server"
          name        = "Prompt arrived → first output, p75 / p90 by path (ms, every app)"
          description = "reply_started.server_first_output_ms per day, by path: new (the prompt came with the session create, so it waits for the boot) or running."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [for pct in ["p75", "p90"] : {
                kind = "EventsNode", event = "reply_started", name = "reply_started", custom_name = pct, math = pct, math_property = "server_first_output_ms"
              }]
              breakdownFilter = { breakdown = "path", breakdown_type = "event" }
              trendsFilter    = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "prompt_steps_median"
          name        = "Where a reply's wait goes, median per step (ms, 7 days)"
          description = "Median of each reply_started step over 7 days. The gateway steps sit inside box_model_wait_ms."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_7d
              interval           = "day"
              series = [for step in local.prompt_steps : {
                kind = "EventsNode", event = "reply_started", name = "reply_started", custom_name = step, math = "median", math_property = step
              }]
              trendsFilter = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "prompt_steps_p90"
          name        = "Where a slow reply's wait goes, p90 per step (ms, 7 days)"
          description = "p90 of each reply_started step over 7 days."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_7d
              interval           = "day"
              series = [for step in local.prompt_steps : {
                kind = "EventsNode", event = "reply_started", name = "reply_started", custom_name = step, math = "p90", math_property = step
              }]
              trendsFilter = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "model_first_byte"
          name        = "Model first byte, p75 by model (ms, 30 days)"
          description = "reply_started.model_first_byte_ms: the gateway's request to the model provider until its response started, top 15 models."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "reply_started", name = "reply_started", math = "p75", math_property = "model_first_byte_ms" }]
              breakdownFilter    = { breakdown = "model", breakdown_type = "event", breakdown_limit = 15 }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "prompts_by_client"
          name        = "Timed prompts by app"
          description = "reply_started per day by client (web, desktop, cli, mobile, sdk)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "reply_started", name = "reply_started", math = "total" }]
              breakdownFilter    = { breakdown = "client", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "boot_steps_median"
          name        = "Where a boot's time goes, median per step (ms, 7 days)"
          description = "Median of each session_started step over 7 days. platinum_vm_ms sits inside platinum_ms."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_7d
              interval           = "day"
              series = [for step in local.boot_steps : {
                kind = "EventsNode", event = "session_started", name = "session_started", custom_name = step, math = "median", math_property = step
              }]
              trendsFilter = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "boot_steps_p90"
          name        = "Where a slow boot's time goes, p90 per step (ms, 7 days)"
          description = "p90 of each session_started step over 7 days."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_7d
              interval           = "day"
              series = [for step in local.boot_steps : {
                kind = "EventsNode", event = "session_started", name = "session_started", custom_name = step, math = "p90", math_property = step
              }]
              trendsFilter = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "boot_by_path"
          name        = "Boot time p75 by path (ms)"
          description = "session_started.boot_ms p75 per day by path: new (a new box), wake (a stopped box restored), restart."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "session_started", name = "session_started", math = "p75", math_property = "boot_ms" }]
              breakdownFilter    = { breakdown = "path", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "provider_create"
          name        = "Sandbox create and volume open, p75 / p90 (ms)"
          description = "session_started.platinum_ms (the provider's create call), platinum_vm_ms (its VM step) and volume_open_ms, per day."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = flatten([for step in ["platinum_ms", "platinum_vm_ms", "volume_open_ms"] : [for pct in ["p75", "p90"] : {
                kind = "EventsNode", event = "session_started", name = "session_started", custom_name = "${step} ${pct}", math = pct, math_property = step
              }]])
              trendsFilter = { display = "ActionsLineGraph" }
            }
          }
        },
      ]
    }

    adoption = {
      name        = "Kortix · Setup & adoption"
      description = "How workspaces use triggers, connectors, apps and artifacts, who does the work (a person, their agent, or an automation), and where billing gates bite."
      intro       = "## Setup & adoption\nAgents do most setup work, so most tiles read the daily usage summaries (`*_usage_daily`, one per workspace and day, sent at 02:00 UTC for the day before) and count every path: the web, the CLI, an agent, a kortix.yaml edit. Event tiles say who acted: `person`, `agent` (in a session a person started, counted for that person) or `automation` (a trigger, a channel or the system). Data starts with the release after v0.16.11; the first run backfills 30 days of summaries."
      insights = [
        {
          key         = "feature_use"
          name        = "Workspaces using each feature (weekly)"
          description = "Distinct workspaces per week with at least one trigger run, connector call, app deploy (by a person or an agent) or published artifact. From the daily usage summaries."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series = [
                { kind = "EventsNode", event = "trigger_usage_daily", name = "trigger_usage_daily", custom_name = "Ran a trigger", math = "hogql", math_hogql = local.workspaces, properties = [{ key = "runs", value = 0, operator = "gt", type = "event" }] },
                { kind = "EventsNode", event = "connector_usage_daily", name = "connector_usage_daily", custom_name = "Called a connector", math = "hogql", math_hogql = local.workspaces, properties = [{ key = "calls", value = 0, operator = "gt", type = "event" }] },
                { kind = "EventsNode", event = "app_usage_daily", name = "app_usage_daily", custom_name = "Deployed an app", math = "hogql", math_hogql = local.workspaces, properties = [{ key = "deploys", value = 0, operator = "gt", type = "event" }] },
                { kind = "EventsNode", event = "artifact_usage_daily", name = "artifact_usage_daily", custom_name = "Published an artifact", math = "hogql", math_hogql = local.workspaces, properties = [{ key = "published", value = 0, operator = "gt", type = "event" }] },
              ]
              trendsFilter = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "feature_setup"
          name        = "Workspaces with each feature set up (daily)"
          description = "Distinct workspaces at the end of each day with an enabled trigger (built-in reflectors and session reminders excluded), an installed connector (the workspace computer excluded), a running app, or an artifact. State counts ride on the latest day's summary only."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = "trigger_usage_daily", name = "trigger_usage_daily", custom_name = "Enabled trigger", math = "hogql", math_hogql = local.workspaces, properties = [{ key = "enabled", value = 0, operator = "gt", type = "event" }] },
                { kind = "EventsNode", event = "connector_usage_daily", name = "connector_usage_daily", custom_name = "Installed connector", math = "hogql", math_hogql = local.workspaces, properties = [{ key = "installed", value = 0, operator = "gt", type = "event" }] },
                { kind = "EventsNode", event = "app_usage_daily", name = "app_usage_daily", custom_name = "Running app", math = "hogql", math_hogql = local.workspaces, properties = [{ key = "apps_running", value = 0, operator = "gt", type = "event" }] },
                { kind = "EventsNode", event = "artifact_usage_daily", name = "artifact_usage_daily", custom_name = "Has an artifact", math = "hogql", math_hogql = local.workspaces, properties = [{ key = "artifacts", value = 0, operator = "gt", type = "event" }] },
              ]
              trendsFilter = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "triggers"
          name        = "Trigger runs by outcome"
          description = "Per day, from trigger_usage_daily: runs that succeeded, failed (the session ended in error), never started (dead-lettered, failed or refused before a session), or were skipped. Built-in reflector triggers are excluded."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = "trigger_usage_daily", name = "trigger_usage_daily", custom_name = "Succeeded", math = "sum", math_property = "succeeded" },
                { kind = "EventsNode", event = "trigger_usage_daily", name = "trigger_usage_daily", custom_name = "Failed", math = "sum", math_property = "failed" },
                { kind = "EventsNode", event = "trigger_usage_daily", name = "trigger_usage_daily", custom_name = "Never started", math = "sum", math_property = "not_started" },
                { kind = "EventsNode", event = "trigger_usage_daily", name = "trigger_usage_daily", custom_name = "Skipped", math = "sum", math_property = "skipped" },
              ]
              trendsFilter = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "trigger_refused"
          name        = "Trigger runs refused: no credits, no model"
          description = "Per day, from trigger_usage_daily: runs the billing gate refused (out of credits) and runs whose model is not available to the account. Both are part of \"Never started\"."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = "trigger_usage_daily", name = "trigger_usage_daily", custom_name = "Out of credits", math = "sum", math_property = "no_credits" },
                { kind = "EventsNode", event = "trigger_usage_daily", name = "trigger_usage_daily", custom_name = "Model not available", math = "sum", math_property = "no_model" },
              ]
              trendsFilter = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "trigger_kinds"
          name        = "Trigger runs by kind"
          description = "sum(trigger_usage_daily.runs) per week by kind: cron, webhook, event, reminder (a session's own reminder), manual, app, change_request, monitor."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series             = [{ kind = "EventsNode", event = "trigger_usage_daily", name = "trigger_usage_daily", custom_name = "Runs", math = "sum", math_property = "runs" }]
              breakdownFilter    = { breakdown = "kind", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "triggers_created"
          name        = "Triggers created, by who"
          description = "trigger_created per week. `kortix.yaml`: a trigger that appeared when the manifest synced (an agent or a person edited the file). `person` / `agent` / `automation`: the triggers API."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series             = [{ kind = "EventsNode", event = "trigger_created", name = "trigger_created", math = "total" }]
              breakdownFilter    = { breakdown = local.actor_or_manifest, breakdown_type = "hogql" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "connectors"
          name        = "Connector calls by outcome"
          description = "Per day, from connector_usage_daily: calls that succeeded, were denied by policy, failed, or waited for a person's approval."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = "connector_usage_daily", name = "connector_usage_daily", custom_name = "OK", math = "sum", math_property = "ok" },
                { kind = "EventsNode", event = "connector_usage_daily", name = "connector_usage_daily", custom_name = "Denied", math = "sum", math_property = "denied" },
                { kind = "EventsNode", event = "connector_usage_daily", name = "connector_usage_daily", custom_name = "Error", math = "sum", math_property = "error" },
                { kind = "EventsNode", event = "connector_usage_daily", name = "connector_usage_daily", custom_name = "Needs approval", math = "sum", math_property = "approval" },
              ]
              trendsFilter = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "connector_apps"
          name        = "Connector calls by app (30 days)"
          description = "sum(connector_usage_daily.calls) by app. The app is our catalog id (gmail, linear, slack). `custom`: a server or API the customer named. `other`: an app fewer than 3 accounts use. A connector's slug, name and URL are never sent."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "connector_usage_daily", name = "connector_usage_daily", custom_name = "Calls", math = "sum", math_property = "calls" }]
              breakdownFilter    = { breakdown = "app", breakdown_type = "event", breakdown_limit = 20 }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "connectors_added"
          name        = "Connectors added by app (30 days)"
          description = "sum(connector_usage_daily.added) by app: every path, including connectors an agent writes into kortix.yaml. The workspace computer is excluded."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "connector_usage_daily", name = "connector_usage_daily", custom_name = "Added", math = "sum", math_property = "added" }]
              breakdownFilter    = { breakdown = "app", breakdown_type = "event", breakdown_limit = 20 }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "connector_funnel"
          name        = "Connector added → connected (1 day)"
          description = "People who added a connector through the API (web, CLI or their agent) and finished connecting it (OAuth or a credential) within a day. Connectors from kortix.yaml are not in this funnel."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "connector_added", name = "connector_added" },
                { kind = "EventsNode", event = "connector_connected", name = "connector_connected" },
              ]
              funnelsFilter = {
                funnelVizType            = "steps"
                funnelWindowInterval     = 1
                funnelWindowIntervalUnit = "day"
              }
            }
          }
        },
        {
          key         = "apps"
          name        = "App deploys by who"
          description = "Per week, from app_usage_daily: deploys an agent made, deploys a person made, and platform refreshes (a new runtime for an app that already runs)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series = [
                { kind = "EventsNode", event = "app_usage_daily", name = "app_usage_daily", custom_name = "By an agent", math = "sum", math_property = "by_agent" },
                { kind = "EventsNode", event = "app_usage_daily", name = "app_usage_daily", custom_name = "By a person", math = "sum", math_property = "by_person" },
                { kind = "EventsNode", event = "app_usage_daily", name = "app_usage_daily", custom_name = "Platform refresh", math = "sum", math_property = "refreshes" },
              ]
              trendsFilter = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "app_outcomes"
          name        = "App deploys: live vs failed"
          description = "Per day, from app_usage_daily: deploys by a person or an agent that went live, and those that failed. Platform refreshes are not counted."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = "app_usage_daily", name = "app_usage_daily", custom_name = "Live", math = "sum", math_property = "ready" },
                { kind = "EventsNode", event = "app_usage_daily", name = "app_usage_daily", custom_name = "Failed", math = "sum", math_property = "failed" },
              ]
              trendsFilter = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "artifacts"
          name        = "Artifacts published, by who"
          description = "artifact_published per day by actor: a person, their agent, or an automation (a trigger or channel session)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "artifact_published", name = "artifact_published", math = "total" }]
              breakdownFilter    = { breakdown = "actor", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "artifact_kinds"
          name        = "Artifacts published by kind (30 days)"
          description = "artifact_published by kind: doc, page, deck, sheet, design and the rest."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "artifact_published", name = "artifact_published", math = "total" }]
              breakdownFilter    = { breakdown = "kind", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "artifact_reach"
          name        = "Artifacts shared and read by others"
          description = "Per week: artifact_shared (sharing widened or people added), artifact_viewed (a person opened someone else's artifact; once per person, artifact and day) and the distinct people who did."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series = [
                { kind = "EventsNode", event = "artifact_shared", name = "artifact_shared", custom_name = "Shared", math = "total" },
                { kind = "EventsNode", event = "artifact_viewed", name = "artifact_viewed", custom_name = "Opened by others", math = "total" },
                { kind = "EventsNode", event = "artifact_viewed", name = "artifact_viewed", custom_name = "Readers", math = "dau" },
              ]
              trendsFilter = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "secrets"
          name        = "Secrets created by kind"
          description = "secret_created broken down by name_kind (provider key vs other). Names and values are never sent."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "secret_created", name = "secret_created", math = "total" }]
              breakdownFilter    = { breakdown = "name_kind", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "feature_flags"
          name        = "Feature flags toggled"
          description = "feature_flag_toggled broken down by key."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "feature_flag_toggled", name = "feature_flag_toggled", math = "total" }]
              breakdownFilter    = { breakdown = "key", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "billing_gate"
          name        = "Billing gate hits by place"
          description = "billing_gate_hit (HTTP 402) broken down by where (session_start, session_create, prompt, model_switch, dictation). The web app refuses most blocked sends itself: billing_modal_shown counts those."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "billing_gate_hit", name = "billing_gate_hit", math = "total" }]
              breakdownFilter    = { breakdown = "where", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "billing_funnel"
          name        = "Checkout → subscription"
          description = "checkout_started, subscription_activated and subscription_cancelled per week, by tier."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series = [
                { kind = "EventsNode", event = "checkout_started", name = "checkout_started", math = "total" },
                { kind = "EventsNode", event = "subscription_activated", name = "subscription_activated", math = "total" },
                { kind = "EventsNode", event = "subscription_cancelled", name = "subscription_cancelled", math = "total" },
              ]
              breakdownFilter = { breakdown = "tier", breakdown_type = "event" }
              trendsFilter    = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "topups"
          name        = "Credits topped up (USD, weekly)"
          description = "sum(credits_topped_up.amount_usd) per week."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series             = [{ kind = "EventsNode", event = "credits_topped_up", name = "credits_topped_up", math = "sum", math_property = "amount_usd" }]
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
      ]
    }

    acquisition = {
      name        = "Kortix · Acquisition"
      description = "Where visitors come from, what they land on, and how many become users."
      intro       = "## Acquisition\nVisitors by day and by source (referrer, UTM), landing pages and bounce from the sessions table, first-touch source of signups, and the visitor → signup rate. Client-side `$pageview` joins server-side `user_signed_up` through identify."
      insights = [
        {
          key         = "visitors"
          name        = "Visitors and pageviews per day"
          description = "Unique visitors (DAU on $pageview) and total pageviews."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = "$pageview", name = "$pageview", math = "dau", custom_name = "Unique visitors" },
                { kind = "EventsNode", event = "$pageview", name = "$pageview", math = "total", custom_name = "Pageviews" },
              ]
            }
          }
        },
        {
          key         = "referrers"
          name        = "Visitors by referring domain"
          description = "Unique visitors in the last 30 days, split by $referring_domain."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "$pageview", name = "$pageview", math = "dau" }]
              breakdownFilter    = { breakdown = "$referring_domain", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "utm_source"
          name        = "Visitors by UTM source"
          description = "Unique visitors in the last 30 days, split by utm_source (PostHog captures UTM parameters on every pageview)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "$pageview", name = "$pageview", math = "dau" }]
              breakdownFilter    = { breakdown = "utm_source", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "utm_campaign"
          name        = "Visitors by UTM campaign"
          description = "Unique visitors in the last 30 days, split by utm_campaign."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "$pageview", name = "$pageview", math = "dau" }]
              breakdownFilter    = { breakdown = "utm_campaign", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "landing_pages"
          name        = "Landing pages"
          description = "Sessions per entry path with bounce rate, last 30 days (sessions table)."
          query = {
            kind = "DataTableNode"
            source = {
              kind  = "HogQLQuery"
              query = "SELECT $entry_pathname AS landing_path, count() AS sessions, round(100 * avg($is_bounce), 1) AS bounce_pct FROM sessions WHERE $start_timestamp >= now() - INTERVAL 30 DAY AND $entry_current_url LIKE 'https://kortix.com/%' GROUP BY landing_path ORDER BY sessions DESC LIMIT 25"
            }
          }
        },
        {
          key         = "session_quality"
          name        = "Sessions, bounce rate and duration per day"
          description = "Browser sessions per day with bounce rate (%) and average duration (seconds)."
          query = {
            kind = "DataTableNode"
            source = {
              kind  = "HogQLQuery"
              query = "SELECT toStartOfDay($start_timestamp) AS day, count() AS sessions, round(100 * avg($is_bounce), 1) AS bounce_pct, round(avg($session_duration)) AS avg_duration_s FROM sessions WHERE $start_timestamp >= now() - INTERVAL 30 DAY AND $entry_current_url LIKE 'https://kortix.com/%' GROUP BY day ORDER BY day"
            }
          }
        },
        {
          key         = "signups_first_touch"
          name        = "Signups by source"
          description = "user_signed_up split by signup_source: the campaign's utm_source, else the site that sent them, else direct. None: not known (an app sign-up, or a visitor who rejected analytics)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "user_signed_up", name = "user_signed_up", math = "total" }]
              breakdownFilter    = { breakdown = "signup_source", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "self_reported_source"
          name        = "How did you hear about Kortix?"
          description = "New people's answer to the first question after sign-up (web and the mobile app). `skipped`: they pressed Skip. Catches $direct visitors who saw a video or ad."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              series = [{
                kind       = "EventsNode"
                event      = "signup_question_answered"
                name       = "signup_question_answered"
                math       = "dau"
                properties = [{ key = "question", value = "heard_from", operator = "exact", type = "event" }]
              }]
              breakdownFilter = { breakdown = "answer", breakdown_type = "event" }
              trendsFilter    = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "signup_use_case"
          name        = "What will you use Kortix for?"
          description = "New people's answer to the second question after sign-up (web). `skipped`: they pressed Skip."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              series = [{
                kind       = "EventsNode"
                event      = "signup_question_answered"
                name       = "signup_question_answered"
                math       = "dau"
                properties = [{ key = "question", value = "use_case", operator = "exact", type = "event" }]
              }]
              breakdownFilter = { breakdown = "answer", breakdown_type = "event" }
              trendsFilter    = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "setup_steps"
          name        = "New people: where the setup loses them (30 days)"
          description = "People who signed up, and how many of them reached each step of the setup, the trial Checkout, a connected card and the first charge after the 7-day trial. Steps depend on the person (Slack or Teams only when /signup heard so, sign-in only with an app picked), so compare the counts, not each step with the one above it."
          query = {
            kind = "DataTableNode"
            source = {
              kind    = "HogQLQuery"
              filters = { filterTestAccounts = true, dateRange = local.last_30d }
              query   = <<-SQL
                SELECT
                  tupleElement(stage, 2) AS step,
                  countIf(has(reached, tupleElement(stage, 1))) AS people,
                  round(100 * people / count(), 1) AS pct_of_signups
                FROM (
                  SELECT
                    person_id,
                    groupUniqArray(multiIf(
                      event = 'signup_question_answered', concat('q:', toString(properties.question)),
                      event = 'onboarding_step_viewed', concat('s:', toString(properties.step)),
                      event = 'subscription_activated', if(properties.signup_trial = true, 'card', 'paid_checkout'),
                      event
                    )) AS reached
                  FROM events
                  WHERE {filters}
                    AND event IN ('user_signed_up', 'signup_question_answered', 'onboarding_step_viewed', 'checkout_started', 'subscription_activated', 'trial_converted')
                  GROUP BY person_id
                  HAVING has(reached, 'user_signed_up')
                )
                ARRAY JOIN [
                  ('user_signed_up', '1. Signed up'),
                  ('q:heard_from', '2. Answered: heard about Kortix'),
                  ('q:use_case', '3. Answered: use case'),
                  ('s:chat', '4. Saw: Slack or Teams'),
                  ('s:apps', '5. Saw: tools'),
                  ('s:connect', '6. Saw: sign in to tools'),
                  ('s:invite', '7. Saw: invite team'),
                  ('checkout_started', '8. Opened the card page'),
                  ('card', '9. Connected a card'),
                  ('trial_converted', '10. Paid after the trial')
                ] AS stage
                GROUP BY stage
                ORDER BY toInt(splitByChar('.', step)[1])
              SQL
            }
          }
        },
        {
          key         = "self_reported_source_to_trial"
          name        = "Heard from → card connected (90 days)"
          description = "People per answer to \"How did you hear about Kortix?\", and how many of them put a card in on the signup trial. A person who changed the answer counts under the last one."
          query = {
            kind = "DataTableNode"
            source = {
              kind    = "HogQLQuery"
              filters = { filterTestAccounts = true, dateRange = local.last_90d }
              query   = <<-SQL
                SELECT
                  answer,
                  count() AS people,
                  countIf(card) AS connected_card,
                  round(100 * connected_card / people, 1) AS pct
                FROM (
                  SELECT
                    person_id,
                    argMaxIf(toString(properties.answer), timestamp, event = 'signup_question_answered') AS answer,
                    countIf(event = 'signup_question_answered') > 0 AS answered,
                    countIf(event = 'subscription_activated') > 0 AS card
                  FROM events
                  WHERE {filters}
                    AND ((event = 'subscription_activated' AND properties.signup_trial = true) OR (event = 'signup_question_answered' AND properties.question = 'heard_from'))
                  GROUP BY person_id
                )
                WHERE answered
                GROUP BY answer
                ORDER BY people DESC
              SQL
            }
          }
        },
        {
          key         = "visitor_to_signup"
          name        = "Visitor → signup (7-day window)"
          description = "Unique visitors who created an account within 7 days of their first pageview."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "$pageview", name = "$pageview" },
                { kind = "EventsNode", event = "user_signed_up", name = "user_signed_up" },
              ]
              funnelsFilter = { funnelVizType = "steps", funnelWindowInterval = 7, funnelWindowIntervalUnit = "day" }
            }
          }
        },
      ]
    }

    stories = {
      name        = "Kortix · Stories"
      description = "The scroll stories at /stories/<slug>: who comes, how far they scroll, and what they press."
      intro       = "## Stories\nThe scroll stories (`/stories/<slug>`), one ad landing page each. `story_progress` marks 25, 50 and 75 percent of the way to the last frame, and 100 when the last frame with both buttons shows. Buttons carry `source` = `story-<slug>-bar` (top bar) or `story-<slug>-end` (last frame). Start for free is `cta_signup_clicked`, Book a call is `demo_opened`, then `demo_requested` and `demo_booked`. Production only; the web reports on kortix.com."
      insights = [
        {
          key         = "at_a_glance"
          name        = "Stories at a glance (30 days)"
          description = "Per story: unique visitors, how many reached half and the last frame, and how many pressed each button, requested a demo and booked a call."
          query = {
            kind = "DataTableNode"
            source = {
              kind    = "HogQLQuery"
              filters = { filterTestAccounts = true, dateRange = local.last_30d }
              query   = <<-SQL
                SELECT
                  extract(properties.$pathname, '/stories/([a-z0-9-]+)') AS story,
                  uniqIf(person_id, event = '$pageview') AS visitors,
                  uniqIf(person_id, event = 'story_progress' AND toString(properties.percent) = '50') AS reached_half,
                  uniqIf(person_id, event = 'story_progress' AND toString(properties.percent) = '100') AS reached_end,
                  round(100 * reached_end / nullIf(visitors, 0), 1) AS end_pct,
                  uniqIf(person_id, event = 'cta_signup_clicked') AS start_clicks,
                  uniqIf(person_id, event = 'demo_opened') AS call_clicks,
                  uniqIf(person_id, event = 'demo_requested') AS demo_requests,
                  uniqIf(person_id, event = 'demo_booked') AS calls_booked
                FROM events
                WHERE {filters}
                  AND event IN ('$pageview', 'story_progress', 'cta_signup_clicked', 'demo_opened', 'demo_requested', 'demo_booked')
                  AND match(properties.$pathname, '^/([a-z]{2}/)?stories/[a-z0-9-]+/?$')
                GROUP BY story
                ORDER BY visitors DESC
              SQL
            }
          }
        },
        {
          key         = "visitors"
          name        = "Story visitors per day"
          description = "Unique visitors per day on each story page."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "$pageview", name = "$pageview", math = "dau", properties = local.story_page }]
              breakdownFilter    = { breakdown = "$pathname", breakdown_type = "event" }
            }
          }
        },
        {
          key         = "depth"
          name        = "How far people scroll, per story"
          description = "Story page → 25% → 50% → 75% → last frame, within one hour, split by story."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = concat(
                [{ kind = "EventsNode", event = "$pageview", name = "$pageview", custom_name = "Story page", properties = local.story_page }],
                [for p in [25, 50, 75, 100] : local.story_progress[p]],
              )
              breakdownFilter = { breakdown = "$pathname", breakdown_type = "event" }
              funnelsFilter   = { funnelVizType = "steps", funnelWindowInterval = 1, funnelWindowIntervalUnit = "hour" }
            }
          }
        },
        {
          key         = "depth_device"
          name        = "How far people scroll, phone vs desktop"
          description = "The same funnel, split by device type: a story that loses phones and keeps desktops needs a phone fix."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = concat(
                [{ kind = "EventsNode", event = "$pageview", name = "$pageview", custom_name = "Story page", properties = local.story_page }],
                [for p in [25, 50, 75, 100] : local.story_progress[p]],
              )
              breakdownFilter = { breakdown = "$device_type", breakdown_type = "event" }
              funnelsFilter   = { funnelVizType = "steps", funnelWindowInterval = 1, funnelWindowIntervalUnit = "hour" }
            }
          }
        },
        {
          key         = "buttons"
          name        = "Button presses by story and spot"
          description = "Start for free (cta_signup_clicked) and Book a call (demo_opened) per button, last 30 days. -bar is the top bar, -end the last frame."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "cta_signup_clicked", name = "cta_signup_clicked", math = "total", custom_name = "Start for free", properties = local.story_button },
                { kind = "EventsNode", event = "demo_opened", name = "demo_opened", math = "total", custom_name = "Book a call", properties = local.story_button },
              ]
              breakdownFilter = { breakdown = "source", breakdown_type = "event" }
              trendsFilter    = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "demo_funnel"
          name        = "Book a call: opened → requested → booked"
          description = "From a story button: the demo form opened, the form was stored, a call was booked in the calendar. Within one day, split by button."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              series = [
                { kind = "EventsNode", event = "demo_opened", name = "demo_opened", properties = local.story_button },
                { kind = "EventsNode", event = "demo_requested", name = "demo_requested", properties = local.story_button },
                { kind = "EventsNode", event = "demo_booked", name = "demo_booked", properties = local.story_button },
              ]
              breakdownFilter = { breakdown = "source", breakdown_type = "event" }
              funnelsFilter   = { funnelVizType = "steps", funnelWindowInterval = 1, funnelWindowIntervalUnit = "day" }
            }
          }
        },
        {
          key         = "signup_funnel"
          name        = "Story visitor → signup (7-day window)"
          description = "Visitors of a story who created an account within 7 days, split by the story they saw. A sign-up through Google before the visitor accepted cookies can lose the link to the visit."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "$pageview", name = "$pageview", custom_name = "Story page", properties = local.story_page },
                { kind = "EventsNode", event = "user_signed_up", name = "user_signed_up" },
              ]
              breakdownFilter = { breakdown = "$pathname", breakdown_type = "event" }
              funnelsFilter   = { funnelVizType = "steps", funnelWindowInterval = 7, funnelWindowIntervalUnit = "day" }
            }
          }
        },
        {
          key         = "first_touch_signups"
          name        = "Signups whose first page was a story"
          description = "user_signed_up per week, split by the person's first page ($initial_pathname), for people who landed on a story."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series             = [{ kind = "EventsNode", event = "user_signed_up", name = "user_signed_up", math = "total" }]
              properties         = [{ key = "$initial_pathname", value = "^/([a-z]{2}/)?stories", operator = "regex", type = "person" }]
              breakdownFilter    = { breakdown = "$initial_pathname", breakdown_type = "person" }
            }
          }
        },
        {
          key         = "utm_source"
          name        = "Story visitors by UTM source"
          description = "Unique story visitors in the last 30 days, split by utm_source (the ad platform or channel)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "$pageview", name = "$pageview", math = "dau", properties = local.story_page }]
              breakdownFilter    = { breakdown = "utm_source", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "utm_campaign"
          name        = "Story visitors by UTM campaign"
          description = "Unique story visitors in the last 30 days, split by utm_campaign (one per ad campaign)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [{ kind = "EventsNode", event = "$pageview", name = "$pageview", math = "dau", properties = local.story_page }]
              breakdownFilter    = { breakdown = "utm_campaign", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
      ]
    }

    conversion = {
      name        = "Kortix · Conversion"
      description = "Cards connected on the signup trial, the trial's first charge, conversion goals (signed up, activated, card connected, subscribed, topped up, paid) and the funnels between them."
      intro       = "## Conversion\n**Card connected** is the number to move: a new person puts a card in on the signup trial's Checkout (`subscription_activated` with `signup_trial = true`, from the Stripe webhook). No money yet. Seven days later the trial's first charge is `trial_converted`; a declined charge is `payment_failed` (`trial_charge = true`, `decline_code` = the bank's reason, one event per Stripe attempt); a trial that ends unpaid is `subscription_cancelled` with `signup_trial = true, paid = false`.\nGoals are PostHog actions (Data → Actions, also selectable as Web analytics conversion goals): **Signed up**, **Activated** (first prompt), **Card connected**, **Subscribed** (a paid checkout or a trial's first charge, never the card alone), **Topped up**, **Paid** (money in: Subscribed, plan_raised or credits_topped_up). Since 2026-11-09 one-off top-ups exist only for Enterprise. Funnels count unique people unless the tile says by workspace; the window is stated per tile."
      insights = [
        {
          key         = "cards_7d"
          name        = "Cards connected (7 days)"
          description = "New people who put a card in on the signup trial's Checkout in the last 7 days, against the 7 days before. subscription_activated with signup_trial = true."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_7d
              series             = [local.card_connected]
              compareFilter      = { compare = true }
              trendsFilter       = { display = "BoldNumber" }
            }
          }
        },
        {
          key         = "cards_per_day"
          name        = "Cards connected per day"
          description = "Signup-trial cards per day (subscription_activated, signup_trial = true). One per subscription."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [local.card_connected]
              trendsFilter       = { display = "ActionsBar", showValuesOnSeries = true }
            }
          }
        },
        {
          key         = "card_to_first_charge"
          name        = "Card connected → first charge (14-day window)"
          description = "Of the people who put a card in, how many paid the first charge when the 7-day trial ended or picked a plan before it (trial_converted). Cards from the last 7 days are still in their trial."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              series             = [local.card_connected_step, local.trial_converted_step]
              funnelsFilter      = { funnelVizType = "steps", funnelWindowInterval = 14, funnelWindowIntervalUnit = "day" }
            }
          }
        },
        {
          key         = "trial_outcomes"
          name        = "Trials per day: card in, first charge, declined, ended unpaid"
          description = "Cards connected, first charges after the trial (trial_converted), first charges that failed (payment_failed, trial_charge = true, attempt 1: the bank declined, or Stripe blocked the card; Stripe retries, a later retry can still pay) and trials that ended without a payment (subscription_cancelled, signup_trial = true, paid = false: cancelled, every retry failed, or the workspace was deleted)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [local.card_connected, local.trial_converted, local.trial_charge_declined, local.trial_lost]
              trendsFilter       = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "cards_by_source"
          name        = "Cards connected by sign-up source (30 days)"
          description = "Signup-trial cards split by the person's signup_source: the campaign's utm_source, else the site that sent them, else direct. None: not known (an app sign-up, or a visitor who rejected analytics)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series             = [local.card_connected]
              breakdownFilter    = { breakdown = "signup_source", breakdown_type = "person" }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "onboarding_chat_cost"
          name        = "Onboarding chat: AI cost per connected card (30 days)"
          description = "Experiment signup-chat. What Kortix paid for the chat before the card (AI and web searches, onboarding_chat_generated.cost_usd), by the day of the person's first AI answer, and how many of them connected a card. No row until the experiment runs."
          query = {
            kind = "DataTableNode"
            source = {
              kind    = "HogQLQuery"
              filters = { filterTestAccounts = true, dateRange = local.last_30d }
              query   = <<-SQL
                SELECT
                  day,
                  count() AS people,
                  round(sum(cost), 2) AS cost_usd,
                  round(sum(cost) / count(), 4) AS usd_per_person,
                  countIf(card) AS cards,
                  if(cards = 0, NULL, round(sum(cost) / cards, 3)) AS usd_per_card
                FROM (
                  SELECT
                    person_id,
                    toDate(minIf(timestamp, event = 'onboarding_chat_generated')) AS day,
                    sumIf(toFloat(properties.cost_usd), event = 'onboarding_chat_generated') AS cost,
                    countIf(event = 'onboarding_chat_generated') AS answers,
                    countIf(event = 'subscription_activated') > 0 AS card
                  FROM events
                  WHERE {filters}
                    AND (event = 'onboarding_chat_generated' OR (event = 'subscription_activated' AND properties.signup_trial = true))
                  GROUP BY person_id
                )
                WHERE answers > 0
                GROUP BY day
                ORDER BY day DESC
              SQL
            }
          }
        },
        {
          key         = "onboarding_chat_card_route"
          name        = "Onboarding chat: how people reach the card, and who connects one (30 days)"
          description = "Experiment signup-chat. document: they pressed Finish this document. questions: they answered every question. Each person counts once, by the last way they reached the card form (signup_chat_step, pay + shown). No row until the experiment runs."
          query = {
            kind = "DataTableNode"
            source = {
              kind    = "HogQLQuery"
              filters = { filterTestAccounts = true, dateRange = local.last_30d }
              query   = <<-SQL
                SELECT
                  via,
                  count() AS saw_card,
                  countIf(card) AS cards,
                  round(100 * countIf(card) / count(), 1) AS percent
                FROM (
                  SELECT
                    person_id,
                    argMaxIf(properties.via, timestamp, event = 'signup_chat_step') AS via,
                    countIf(event = 'signup_chat_step') AS shown,
                    countIf(event = 'subscription_activated') > 0 AS card
                  FROM events
                  WHERE {filters}
                    AND ((event = 'signup_chat_step' AND properties.step = 'pay' AND properties.action = 'shown')
                      OR (event = 'subscription_activated' AND properties.signup_trial = true))
                  GROUP BY person_id
                )
                WHERE shown > 0
                GROUP BY via
                ORDER BY saw_card DESC
              SQL
            }
          }
        },
        {
          key         = "card_page_reminders_funnel"
          name        = "Card page reminder emails: sent → clicked → card (7-day window)"
          description = "People who left the signup trial's Checkout without a card get a reminder email an hour later and a last one a day after (trial_reminder_sent, from the API). Clicked: the email's button landed (trial_reminder_clicked, web). Card: the card went in within 7 days of the email."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "trial_reminder_sent", name = "trial_reminder_sent", custom_name = "Reminder sent" },
                { kind = "EventsNode", event = "trial_reminder_clicked", name = "trial_reminder_clicked", custom_name = "Reminder clicked" },
                local.card_connected_step,
              ]
              funnelsFilter = { funnelVizType = "steps", funnelWindowInterval = 7, funnelWindowIntervalUnit = "day" }
            }
          }
        },
        {
          key         = "card_page_reminders_daily"
          name        = "Card page reminder emails per day: sent, clicked, cards after one"
          description = "Reminder emails sent and clicked per day, and cards connected by people who got at least one reminder first (subscription_activated with reminders_sent > 0). Cards whose Checkout opened before 2026-12-17 carry no reminders_sent."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "EventsNode", event = "trial_reminder_sent", name = "trial_reminder_sent", custom_name = "Reminders sent", math = "total" },
                { kind = "EventsNode", event = "trial_reminder_clicked", name = "trial_reminder_clicked", custom_name = "Reminders clicked", math = "total" },
                merge(local.card_connected, {
                  custom_name = "Cards after a reminder"
                  properties  = concat(local.card_trial, [{ key = "reminders_sent", value = 0, operator = "gt", type = "event" }])
                }),
              ]
              trendsFilter = { display = "ActionsBar" }
            }
          }
        },
        {
          key         = "goals_per_day"
          name        = "Conversion goals per day"
          description = "People reaching each goal per day."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = [
                { kind = "ActionsNode", id = posthog_action.goal["signed_up"].id, name = "Signed up", math = "dau" },
                { kind = "ActionsNode", id = posthog_action.goal["activated"].id, name = "Activated", math = "dau" },
                { kind = "ActionsNode", id = posthog_action.goal["card_connected"].id, name = "Card connected", math = "dau" },
                { kind = "ActionsNode", id = posthog_action.goal["subscribed"].id, name = "Subscribed", math = "dau" },
                { kind = "ActionsNode", id = posthog_action.goal["topped_up"].id, name = "Topped up", math = "dau" },
              ]
            }
          }
        },
        {
          key         = "visitor_to_paid"
          name        = "Visitor → signed up → activated → subscribed (30-day window)"
          description = "The whole conversion path, unique people, 30-day window from the first pageview."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              series = [
                { kind = "EventsNode", event = "$pageview", name = "$pageview" },
                { kind = "ActionsNode", id = posthog_action.goal["signed_up"].id, name = "Signed up" },
                { kind = "ActionsNode", id = posthog_action.goal["activated"].id, name = "Activated" },
                { kind = "ActionsNode", id = posthog_action.goal["subscribed"].id, name = "Subscribed" },
              ]
              funnelsFilter = { funnelVizType = "steps", funnelWindowInterval = 30, funnelWindowIntervalUnit = "day" }
            }
          }
        },
        {
          key         = "signup_to_paid_trend"
          name        = "Signed up → subscribed conversion rate over time"
          description = "Weekly conversion rate from signup to an active subscription (30-day window)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series = [
                { kind = "ActionsNode", id = posthog_action.goal["signed_up"].id, name = "Signed up" },
                { kind = "ActionsNode", id = posthog_action.goal["subscribed"].id, name = "Subscribed" },
              ]
              funnelsFilter = { funnelVizType = "trends", funnelWindowInterval = 30, funnelWindowIntervalUnit = "day" }
            }
          }
        },
        {
          key         = "activated_to_paid"
          name        = "Signed up → activated → subscribed"
          description = "Does activation (a first prompt) precede paying? Compare the drop-off at each step."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              series = [
                { kind = "ActionsNode", id = posthog_action.goal["signed_up"].id, name = "Signed up" },
                { kind = "ActionsNode", id = posthog_action.goal["activated"].id, name = "Activated" },
                { kind = "ActionsNode", id = posthog_action.goal["subscribed"].id, name = "Subscribed" },
              ]
              funnelsFilter = { funnelVizType = "steps", funnelWindowInterval = 30, funnelWindowIntervalUnit = "day" }
            }
          }
        },
        {
          key         = "checkout_by_tier"
          name        = "Checkout started → subscription activated, by tier"
          description = "Checkout completion rate per tier (7-day window)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              series = [
                { kind = "EventsNode", event = "checkout_started", name = "checkout_started" },
                { kind = "EventsNode", event = "subscription_activated", name = "subscription_activated" },
              ]
              breakdownFilter = { breakdown = "tier", breakdown_type = "event" }
              funnelsFilter   = { funnelVizType = "steps", funnelWindowInterval = 7, funnelWindowIntervalUnit = "day" }
            }
          }
        },
        {
          key         = "gate_to_paid"
          name        = "Billing gate hit → paid, by workspace (7-day window)"
          description = "How often an API 402 turns into a payment: a subscription, a plan raise or a top-up. Counted per workspace (account_id): a member hits the gate, the owner pays."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              series = [
                { kind = "EventsNode", event = "billing_gate_hit", name = "billing_gate_hit" },
                { kind = "ActionsNode", id = posthog_action.goal["paid"].id, name = "Paid" },
              ]
              funnelsFilter = {
                funnelVizType            = "steps"
                funnelWindowInterval     = 7
                funnelWindowIntervalUnit = "day"
                funnelAggregateByHogQL   = "properties.account_id"
              }
            }
          }
        },
        {
          key         = "modal_to_paid"
          name        = "Billing modal shown → clicked → paid (7-day window)"
          description = "The billing modal's own funnel, by what opened it (trigger). The web app opens the modal without calling the API, so this counts blocks billing_gate_hit never sees."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              series = [
                { kind = "EventsNode", event = "billing_modal_shown", name = "billing_modal_shown" },
                { kind = "EventsNode", event = "billing_modal_clicked", name = "billing_modal_clicked" },
                { kind = "ActionsNode", id = posthog_action.goal["paid"].id, name = "Paid" },
              ]
              breakdownFilter = { breakdown = "trigger", breakdown_type = "event" }
              funnelsFilter   = { funnelVizType = "steps", funnelWindowInterval = 7, funnelWindowIntervalUnit = "day" }
            }
          }
        },
        {
          key         = "time_to_paid"
          name        = "Time from signup to subscription"
          description = "Distribution of the time between signup and the first active subscription (90-day window)."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "FunnelsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              series = [
                { kind = "ActionsNode", id = posthog_action.goal["signed_up"].id, name = "Signed up" },
                { kind = "ActionsNode", id = posthog_action.goal["subscribed"].id, name = "Subscribed" },
              ]
              funnelsFilter = {
                funnelVizType            = "time_to_convert"
                funnelWindowInterval     = 90
                funnelWindowIntervalUnit = "day"
                funnelFromStep           = 0
                funnelToStep             = 1
              }
            }
          }
        },
        {
          key         = "revenue_events"
          name        = "Subscriptions, raises, top-ups and cancellations per week"
          description = "Paid plans started (a paid checkout, or a trial's first charge: trial_converted), plan_raised, credits_topped_up and subscription_cancelled of plans that took a payment. Trial cards and unpaid trial ends are on the trial tiles."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series = [
                { kind = "EventsNode", event = "subscription_activated", name = "subscription_activated", custom_name = "Paid checkout", math = "total", properties = local.not_card_trial },
                local.trial_converted,
                { kind = "EventsNode", event = "plan_raised", name = "plan_raised", math = "total" },
                { kind = "EventsNode", event = "credits_topped_up", name = "credits_topped_up", math = "total" },
                { kind = "EventsNode", event = "subscription_cancelled", name = "subscription_cancelled", math = "total", properties = [{ key = "paid", value = ["false"], operator = "is_not", type = "event" }] },
              ]
              trendsFilter = { display = "ActionsBar" }
            }
          }
        },
      ]
    }

    speed = {
      name        = "Kortix · Speed"
      description = "How long screens take to show their data, by continent, country and screen."
      intro       = "## Speed\nscreen_ready fires once per navigation when a screen shows its data: the React Query reads behind it settled (no request for 0.5 s), or, on the session screen, the saved conversation is visible. `load` counts from the browser's navigation start (HTML, JS, sign-in and API reads); `route` counts from an in-app route change. The API and the database run in London, so the gap between continents is the cost of distance times the number of sequential API rounds. p75 is the number to hold steady everywhere."
      insights = [
        {
          key         = "ready_by_continent"
          name        = "Page load to data shown, p75 by continent (ms)"
          description = "p75 of screen_ready.duration_ms for page loads (navigation = load), per week, by GeoIP continent."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series             = [{ kind = "EventsNode", event = "screen_ready", name = "screen_ready", math = "p75", math_property = "duration_ms", properties = local.screen_load }]
              breakdownFilter    = { breakdown = "$geoip_continent_name", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "ready_by_country"
          name        = "Page load to data shown, p75 by country (ms, 30 days)"
          description = "p75 of screen_ready.duration_ms for page loads over 30 days, top 25 GeoIP countries."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "screen_ready", name = "screen_ready", math = "p75", math_property = "duration_ms", properties = local.screen_load }]
              breakdownFilter    = { breakdown = "$geoip_country_name", breakdown_type = "event", breakdown_limit = 25 }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "home_session_daily"
          name        = "Workspace home and session, p75 / p90 by day (ms, page loads)"
          description = "screen_ready.duration_ms percentiles for page loads of the two screens people open most."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series = flatten([for screen in [
                { path = "/workspaces/:id", label = "home" },
                { path = "/workspaces/:id/sessions/:id", label = "session" },
                ] : [for pct in ["p75", "p90"] : {
                  kind          = "EventsNode"
                  event         = "screen_ready"
                  name          = "screen_ready"
                  custom_name   = "${screen.label} ${pct}"
                  math          = pct
                  math_property = "duration_ms"
                  properties    = concat(local.screen_load, [{ key = "screen", value = [screen.path], operator = "exact", type = "event" }])
              }]])
              trendsFilter = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "ready_by_screen"
          name        = "Page load to data shown, p75 by screen (ms, 30 days)"
          description = "p75 of screen_ready.duration_ms for page loads over 30 days, by route template."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "screen_ready", name = "screen_ready", math = "p75", math_property = "duration_ms", properties = local.screen_load }]
              breakdownFilter    = { breakdown = "screen", breakdown_type = "event", breakdown_limit = 25 }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
        {
          key         = "route_by_continent"
          name        = "In-app navigation to data shown, p75 by continent (ms)"
          description = "p75 of screen_ready.duration_ms for in-app route changes (navigation = route), per week, by GeoIP continent. Cached screens send no event."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_90d
              interval           = "week"
              series             = [{ kind = "EventsNode", event = "screen_ready", name = "screen_ready", math = "p75", math_property = "duration_ms", properties = [{ key = "navigation", value = ["route"], operator = "exact", type = "event" }] }]
              breakdownFilter    = { breakdown = "$geoip_continent_name", breakdown_type = "event" }
              trendsFilter       = { display = "ActionsLineGraph" }
            }
          }
        },
        {
          key         = "fetches_by_screen"
          name        = "API reads per page load, median by screen (30 days)"
          description = "Median screen_ready.fetches (React Query fetches until the screen settled) for page loads, by route template."
          query = {
            kind = "InsightVizNode"
            source = {
              kind               = "TrendsQuery"
              filterTestAccounts = true
              dateRange          = local.last_30d
              interval           = "day"
              series             = [{ kind = "EventsNode", event = "screen_ready", name = "screen_ready", math = "median", math_property = "fetches", properties = local.screen_load }]
              breakdownFilter    = { breakdown = "screen", breakdown_type = "event", breakdown_limit = 25 }
              trendsFilter       = { display = "ActionsBarValue" }
            }
          }
        },
      ]
    }
  }

  # Conversion goals: PostHog actions, one event each. Reused by the Conversion
  # dashboard (ActionsNode) and selectable as Web analytics conversion goals.
  # A goal matches any one of its steps. A card on the signup trial's Checkout
  # is not money: Subscribed and Paid count a paid checkout or the trial's
  # first charge (trial_converted), never the card alone.
  paid_plan_started = [
    { event = "subscription_activated", properties = local.not_card_trial },
    { event = "trial_converted" },
  ]
  goals = {
    signed_up      = { name = "Goal · Signed up", description = "A person created their account (user_signed_up).", steps_json = jsonencode([{ event = "user_signed_up" }]) }
    activated      = { name = "Goal · Activated", description = "A person sent their first prompt (prompt_sent).", steps_json = jsonencode([{ event = "prompt_sent" }]) }
    card_connected = { name = "Goal · Card connected", description = "A new person put a card in on the signup trial's Checkout (subscription_activated, signup_trial = true). No money yet: the first charge is trial_converted.", steps_json = jsonencode([{ event = "subscription_activated", properties = local.card_trial }]) }
    subscribed     = { name = "Goal · Subscribed", description = "A paid plan started: a paid checkout (subscription_activated, not the signup trial) or a trial's first charge (trial_converted).", steps_json = jsonencode(local.paid_plan_started) }
    topped_up      = { name = "Goal · Topped up", description = "Credits were purchased (credits_topped_up).", steps_json = jsonencode([{ event = "credits_topped_up" }]) }
    paid = {
      name        = "Goal · Paid"
      description = "Money came in: a paid plan started (a paid checkout or a trial's first charge), a plan was raised, or credits were purchased. A trial card alone is not paid."
      steps_json  = jsonencode(concat(local.paid_plan_started, [{ event = "plan_raised" }, { event = "credits_topped_up" }]))
    }
  }

  # "<dashboard>/<insight key>" => insight + its dashboard and position.
  insights = merge([
    for dk, d in local.dashboards : {
      for i, ins in d.insights : "${dk}/${ins.key}" => merge(ins, { dashboard = dk, index = i })
    }
  ]...)
}

resource "posthog_action" "goal" {
  for_each    = local.goals
  name        = each.value.name
  description = each.value.description
  tags        = local.tags
  steps_json  = each.value.steps_json
}

resource "posthog_dashboard" "this" {
  for_each    = local.dashboards
  name        = each.value.name
  description = each.value.description
  pinned      = true
  tags        = local.tags
}

resource "posthog_insight" "this" {
  for_each      = local.insights
  name          = each.value.name
  description   = each.value.description
  query_json    = jsonencode(each.value.query)
  dashboard_ids = [posthog_dashboard.this[each.value.dashboard].id]
  tags          = local.tags
}

resource "posthog_dashboard_layout" "this" {
  for_each     = local.dashboards
  dashboard_id = posthog_dashboard.this[each.key].id

  tiles = concat(
    [{
      text_body        = each.value.intro
      insight_id       = null
      color            = null
      show_description = null
      layouts_json     = jsonencode({ sm = { x = 0, y = 0, w = 12, h = 2 } })
    }],
    [for i, ins in each.value.insights : {
      insight_id       = posthog_insight.this["${each.key}/${ins.key}"].id
      text_body        = null
      color            = null
      show_description = true
      layouts_json     = jsonencode({ sm = { x = (i % 2) * 6, y = 2 + floor(i / 2) * 5, w = 6, h = 5 } })
    }],
  )
}

output "dashboards" {
  description = "Dashboard name => id"
  value       = { for k, d in posthog_dashboard.this : d.name => d.id }
}
