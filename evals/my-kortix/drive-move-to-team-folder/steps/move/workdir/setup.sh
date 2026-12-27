#!/bin/bash
# Two plans in the person's own folder, and the team's folder an admin made at the top of Drive.
printf "# Q1 plan\n\nHire two support agents.\n" > /tmp/q1-plan.md
printf "# Q2 plan\n\nLaunch the partner program.\n" > /tmp/q2-plan.md
kortix drive put /tmp/q1-plan.md "~/q1-plan.md" >/dev/null 2>&1
kortix drive put /tmp/q2-plan.md "~/q2-plan.md" >/dev/null 2>&1
kortix drive mkdir "/Shared/Plans" >/dev/null 2>&1
rm -f /tmp/q1-plan.md /tmp/q2-plan.md
