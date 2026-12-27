#!/usr/bin/env bash
# Copies SOURCE (an image in ECR) to every Docker Hub ref in TARGETS. Called by
# action.yml; contract test: tests/unit/docker-hub-copy-action.test.ts.
#
# Input (environment):
#   SOURCE               <registry>/<repository>:<tag> or @<digest>; Docker is
#                        logged in to its registry (docker-hub-cache)
#   TARGETS              Docker Hub refs, one per line: kortix/kortix-<image>:<tag>
#   DOCKERHUB_USERNAME   the Docker Hub login (aws-env)
#   DOCKERHUB_TOKEN
#   GITHUB_STEP_SUMMARY  optional; gets one line
#
# Docker Hub is tried 4 times, 60, 120 and 240 s apart: its limit is per
# account and per time window, so an immediate retry fails the same way.
# Exit 0 after the copy, and after a `::warning title=Docker Hub copy failed::`
# when the source cannot be read or Docker Hub refuses every attempt: a
# self-host copy never fails a deploy. Exit 2 for a workflow bug: no source,
# no target, or a target that is not kortix/kortix-<image>:<tag>.
set -euo pipefail

SOURCE="${SOURCE:-}"
TARGETS="${TARGETS:-}"
DELAYS=(60 120 240)

[ -n "$SOURCE" ] || { echo "::error::docker-hub-copy: no source image"; exit 2; }
mapfile -t targets < <(printf '%s\n' "$TARGETS" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//; /^$/d')
[ "${#targets[@]}" -gt 0 ] || { echo "::error::docker-hub-copy: no Docker Hub tag to write"; exit 2; }
tag_args=()
for target in "${targets[@]}"; do
  if ! [[ "$target" =~ ^kortix/kortix-[a-z0-9-]+:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]]; then
    echo "::error::docker-hub-copy: '$target' is not a Docker Hub ref kortix/kortix-<image>:<tag>"
    exit 2
  fi
  tag_args+=(--tag "$target")
done

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# The tail of a captured output on one line, without workflow-command syntax.
reason() { tr '\n' ' ' <"$1" | tail -c 300 | sed 's/::/: /g'; }

summary() {
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "- Docker Hub copy of \`$SOURCE\` to ${targets[*]}: $1" >>"$GITHUB_STEP_SUMMARY"
  return 0
}

src="$SOURCE"
warn() {
  echo "::warning title=Docker Hub copy failed::$1 ${targets[*]} keep their previous image until the next deploy. Copy by hand: docker buildx imagetools create ${tag_args[*]} $src"
  summary "failed ($1)"
  exit 0
}

if ! digest="$(docker buildx imagetools inspect "$SOURCE" --format '{{json .Manifest}}' 2>"$work/out" | jq -r '.digest // empty')" \
  || [[ "$digest" != sha256:* ]]; then
  warn "Cannot read $SOURCE: $(reason "$work/out")."
fi
# Copy by digest: a moving source tag cannot change between read and copy.
name="${SOURCE%@*}"
if [[ "${name##*/}" == *:* ]]; then name="${name%:*}"; fi
src="$name@$digest"

if [ -z "${DOCKERHUB_USERNAME:-}" ] || [ -z "${DOCKERHUB_TOKEN:-}" ]; then
  warn "DOCKERHUB_USERNAME or DOCKERHUB_TOKEN is not set."
fi

attempts=$((${#DELAYS[@]} + 1))
logged_in=false
last=""
for ((attempt = 1; attempt <= attempts; attempt++)); do
  if [ "$logged_in" = false ] \
    && printf '%s' "$DOCKERHUB_TOKEN" | docker login --username "$DOCKERHUB_USERNAME" --password-stdin docker.io >"$work/out" 2>&1; then
    logged_in=true
  fi
  if [ "$logged_in" = true ] && docker buildx imagetools create "${tag_args[@]}" "$src" >"$work/out" 2>&1; then
    # buildx prints one `pushing <digest> to <target>` line per tag.
    cat "$work/out"
    for target in "${targets[@]}"; do echo "$target -> $digest"; done
    summary "done, $digest"
    exit 0
  fi
  last="$(reason "$work/out")"
  echo "Attempt $attempt/$attempts failed: $last"
  if [ "$attempt" -lt "$attempts" ]; then
    delay="${DELAYS[$((attempt - 1))]}"
    echo "Retrying in ${delay} s."
    sleep "$delay"
  fi
done
warn "Docker Hub refused $attempts attempts. The last said: $last"
