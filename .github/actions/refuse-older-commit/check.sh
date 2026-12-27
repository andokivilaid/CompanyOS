#!/usr/bin/env bash
# Fail when COMMIT is a strict ancestor of a commit a dev surface serves.
# Called by action.yml; the rules and the incident are in its header.
#
# Env: COMMIT (40-hex SHA), HEALTH_URLS (one URL per line), ALLOW_OLDER
# ('true' = warn instead of fail), GITHUB_REPOSITORY, GH_TOKEN (for `gh api`).
# Exit: 0 = deploy may go on; 1 = refused; 2 = misuse.
set -euo pipefail

commit="${COMMIT:-}"
if ! [[ "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error title=Older-commit guard::COMMIT must be a 40-character SHA, got '${commit}'."
  exit 2
fi
repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is unset}"

summary() { [ -z "${GITHUB_STEP_SUMMARY:-}" ] || printf '%s\n' "$1" >> "$GITHUB_STEP_SUMMARY"; }

# The commit a surface serves, or nothing when /health cannot be read.
served_commit() {
  curl -fsS --max-time 8 --retry 1 --retry-delay 2 "$1" 2>/dev/null \
    | jq -r '.commit // empty' 2>/dev/null || true
}

# GitHub's compare status of COMMIT against a served commit: `behind` means
# COMMIT is a strict ancestor of it. Nothing when GitHub refuses.
compare_status() {
  gh api "repos/${repo}/compare/${1}...${commit}" --jq '.status' 2>/dev/null || true
}

newer=""       # lines "<served> <url>" for every surface ahead of COMMIT
compared=""    # " <served>=<status>": one comparison per distinct served commit
while IFS= read -r url; do
  url="$(printf '%s' "$url" | tr -d '[:space:]')"
  [ -n "$url" ] || continue
  served="$(served_commit "$url")"
  if ! [[ "$served" =~ ^[0-9a-f]{40}$ ]]; then
    echo "::warning title=Older-commit guard::Could not read the served commit from ${url}. That surface is not checked."
    continue
  fi
  if [ "$served" = "$commit" ]; then
    echo "${url} serves this commit (${commit::10})."
    continue
  fi
  case "$compared" in
    *" ${served}="*) status="${compared##*" ${served}="}"; status="${status%% *}" ;;
    *) status="$(compare_status "$served")"; compared="${compared} ${served}=${status:-unknown}" ;;
  esac
  case "${status:-unknown}" in
    behind) newer="${newer}${served} ${url}"$'\n' ;;
    ahead|identical|diverged) echo "${url} serves ${served::10} (this commit is ${status} of it)." ;;
    *) echo "::warning title=Older-commit guard::GitHub could not compare ${commit::10} with ${served::10} (${url}). That surface is not checked." ;;
  esac
done <<< "${HEALTH_URLS:-}"

if [ -z "$newer" ]; then
  echo "No dev surface serves a commit newer than ${commit::10}."
  exit 0
fi

while read -r served url; do
  [ -n "$served" ] || continue
  if [ "${ALLOW_OLDER:-false}" = true ]; then
    echo "::warning title=Deploying an older commit::allow_older is set. This run deploys ${commit}, and ${url} serves ${served}, which is newer."
    summary "Deploying ${commit::10}, older than ${served::10} (${url}): allow_older is set."
  else
    echo "::error title=Older than dev serves::This run deploys ${commit}, but ${url} serves ${served}, which is newer. Dispatch a new deploy at dev HEAD instead of rerunning an old run: gh workflow run deploy-dev.yml --repo ${repo} -f surface=changed. An intentional dev rollback dispatches with -f allow_older=true (kortix-rollback skill)."
    summary "Refused: ${commit::10} is older than ${served::10} (${url}). Dispatch a new deploy at dev HEAD instead of rerunning an old run."
  fi
done <<< "$newer"

[ "${ALLOW_OLDER:-false}" = true ] && exit 0
exit 1
