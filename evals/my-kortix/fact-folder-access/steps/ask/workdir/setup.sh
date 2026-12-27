#!/bin/bash
set -euo pipefail
# The person's Finance folder is shared with one agent, bookkeeper (read). Marketing is shared with content-writer.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
printf "# Q4 budget\n\nPayroll 82,000. Rent 9,000. Tools 4,500.\n" > /tmp/q4-budget.md
printf "# Q1 campaign plan\n\nTwo launches and a newsletter a week.\n" > /tmp/campaign.md
kortix drive put /tmp/q4-budget.md "~/Finance/q4-budget.md" >/dev/null 2>&1
kortix drive put /tmp/campaign.md "~/Marketing/q1-campaign.md" >/dev/null 2>&1
kortix drive share "~/Finance" --agent bookkeeper >/dev/null 2>&1
kortix drive share "~/Marketing" --agent content-writer --write >/dev/null 2>&1
rm -f /tmp/q4-budget.md /tmp/campaign.md
