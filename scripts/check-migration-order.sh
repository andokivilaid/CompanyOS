#!/bin/sh
# Migration-order guard. A migration's 17-digit UTC stamp sets the order in
# which node-pg-migrate applies it. The guard refuses two kinds of stamp:
#
# - Order: one that sorts at or before dev's newest. On dev, staging and prod,
#   node-pg-migrate runs with checkOrder. It refuses a not-run migration that
#   sorts before a run one, so the deploy stops at migrate. On 2026-10-07 #9312
#   merged 20261006182246238_session_changed_notify after dev already had
#   20261007073001000_…; every Deploy Dev then failed at "Apply DB migrations".
# - Clock: one more than 5 minutes ahead of UTC. Every later migration must sort
#   after it, so the next authors date theirs in the future too, and every other
#   branch with a migration waits until the clock passes the newest stamp. On
#   2026-12-04 #13708 merged stamps about 5 h ahead (local time). On 2026-12-05
#   #13788, #13804 and #13807 merged stamps 54, 18 and 6 min ahead, each dated
#   after the one before. Date a migration from date -u or pnpm migrate:create.
#   While dev's newest stamp is ahead of UTC, wait for it: never date after it.
#
# Modes:
#   (pre-push stdin)  "<local ref> <local sha> <remote ref> <remote sha>" lines.
#                     Both rules, on the migrations each pushed branch adds.
#   --staged          pre-commit: the clock rule on the staged new migrations, a
#                     git mv re-date included. No order rule: a branch re-dates
#                     before it pushes. Exits at once when none is staged.
#   --head <rev>      Fetch origin dev, then check <rev> as if pushed.
#   --pr <number>     The same for a pull request's head. Run it right before
#                     gh pr merge, which runs no hook (the contributing skill).
#   --merged <base>   CI: the "Migrations are sequential" job of
#                     .github/workflows/db-migrations.yml, on a push to dev and on
#                     the release pull request that change packages/db/**. The
#                     clock rule on EVERY migration in HEAD's tree: it needs no
#                     base, a cancelled run cannot skip a file, and the job stays
#                     red while dev holds a future stamp. The order rule on
#                     <base>...HEAD. An empty <base> (a manual run) skips the order
#                     rule; a <base> that is not a commit fails and names the check
#                     to run by hand. MIGRATION_ORDER_APPLIED=true, which the
#                     workflow sets on dev and on the release pull request, says a
#                     database may have applied the files: wait, never rename.
#                     Without it, a future file may be the branch's own, and the
#                     advice covers both cases. Reports go to stdout, each header
#                     an ::error::.
#
# The local modes compare against origin/dev, or upstream/dev in a fork
# checkout, whichever has the newer migration. They read the local ref, so fetch
# first. A file that ref already has is never new. With neither ref the order
# rule is skipped with a warning (2026-10-07 #9360: a fork checkout with no
# origin/dev pushed an old duplicate past a silent skip), and the clock rule
# still runs. MIGRATION_ORDER_NOW (epoch seconds) replaces the clock in tests.
set -e
# Byte-wise character ranges: [A-Za-z0-9] must not match accented letters.
LC_ALL=C
export LC_ALL

zero=0000000000000000000000000000000000000000
dir=packages/db/migrations
mode=push
case "${1:-}" in
  --staged) mode=staged ;;
  --merged) mode=merged ;;
  --pr|--head)
    [ -n "${2:-}" ] || { echo "migration-order: $1 needs a value" >&2; exit 2; }
    [ -n "${MIGRATION_ORDER_NO_FETCH:-}" ] || git fetch -q origin dev 2>/dev/null \
      || echo "migration-order: could not fetch origin dev; checking against the local ref" >&2
    if [ "$1" = --pr ]; then
      git fetch -q origin "refs/pull/$2/head" || { echo "migration-order: could not fetch pull request #$2" >&2; exit 2; }
      rev=$(git rev-parse FETCH_HEAD)
    else
      rev=$(git rev-parse --verify "$2^{commit}") || exit 2
    fi
    printf 'refs/heads/check %s refs/heads/check %s\n' "$rev" "$zero" | sh "$0"
    exit $?
    ;;
  -*) echo "migration-order: unknown option $1" >&2; exit 2 ;;
esac

# pre-commit runs this on every commit. One that adds no migration stops here.
if [ "$mode" = staged ]; then
  staged_new=$(git -c core.quotePath=true diff --cached --no-renames --diff-filter=A --name-only -- \
    "$dir/*.sql" "$dir/*.concurrent.ts")
  [ -n "$staged_new" ] || exit 0
fi

now=${MIGRATION_ORDER_NOW:-$(date -u +%s)}
slack=300

# Seconds the 17-digit UTC stamp $1 is ahead of $now (negative: in the past).
# Days-from-civil in POSIX awk: BSD and GNU date take different flags to parse a
# stamp, so do not call date. printf %.0f: mawk 1.3.4 20200120 (Debian 12,
# Ubuntu 22.04) prints a value of 2^31 or more as 2.30604e+09 with print.
ahead_of_now() {
  printf '%s %s\n' "$1" "$now" | awk '{
    y = substr($1, 1, 4) + 0; m = substr($1, 5, 2) + 0; d = substr($1, 7, 2) + 0
    if (m <= 2) y--
    era = int(y / 400); yoe = y - era * 400
    doy = int((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
    doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy
    days = era * 146097 + doe - 719468
    printf "%.0f\n", days * 86400 + substr($1, 9, 2) * 3600 + substr($1, 11, 2) * 60 + substr($1, 13, 2) - $2
  }'
}
# A usable answer is an optional minus sign and digits, with no leading zero
# ($(( 08 )) is an octal error). 0 and -0 are valid.
is_int() {
  case $1 in ''|-|*[!0-9-]*|?*-*|0?*|-0?*) return 1 ;; esac
}

# One time format in every message: 2026-12-05T14:55:00Z. iso reads a stamp or
# a migration path; now_iso prints the current UTC time (GNU date -d, BSD -r).
iso() { printf '%s\n' "${1##*/}" | sed -E 's/^(....)(..)(..)(..)(..)(..).*/\1-\2-\3T\4:\5:\6Z/'; }
now_iso() {
  date -u -d "@$now" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null \
    || date -u -r "$now" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf '@%s' "$now"
}
# "0 h 6 min" for $1 > 0 seconds. Minutes round up: 301 s prints "6 min", never
# "5 min", under a "more than 5 minutes" header.
span() { m=$(( ($1 + 59) / 60 )); printf '%s h %s min' "$((m / 60))" "$((m % 60))"; }
# The 17-digit stamp of a migration path that valid_name accepted.
stamp() { s=${1##*/}; printf '%s' "${s%%_*}"; }

# A new path is data from a branch the guard does not trust. Before any other
# use it must be exactly packages/db/migrations/<17 digits>_<slug>.sql or
# .concurrent.ts, with the slug rule of packages/db/scripts/lint-migrations.ts
# ([A-Za-z0-9][A-Za-z0-9_-]*). A name with a space, a newline, a quote or a
# non-ASCII byte fails (git prints those quoted, with core.quotePath=true), so
# no file name reaches shell arithmetic or a pattern. case patterns, never eval.
# A file name is also never passed through echo (dash and macOS sh expand its
# backslash escapes back into control bytes): report lines use printf '%s'.
valid_name() {
  case $1 in "$dir"/*) n=${1#"$dir"/} ;; *) return 1 ;; esac
  case $n in
    *.concurrent.ts) b=${n%.concurrent.ts} ;;
    *.sql) b=${n%.sql} ;;
    *) return 1 ;;
  esac
  case $b in
    [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]_*) ;;
    *) return 1 ;;
  esac
  slug=${b#*_}
  case $slug in
    ''|[!A-Za-z0-9]*|*[!A-Za-z0-9_-]*) return 1 ;;
  esac
}

# The newest migration in tree $1, or nothing. A 17-digit name sorts by time.
newest_file() {
  git -c core.quotePath=true ls-tree --name-only "$1" -- "$dir/" | while IFS= read -r f; do
    if valid_name "$f"; then printf '%s\n' "$f"; fi
  done | sort | tail -n 1
}

# The base: the commit whose migrations are already merged.
base=""
base_newest=""
bad_base=""
if [ "$mode" = merged ]; then
  if [ -n "${2:-}" ]; then
    base=$(git rev-parse -q --verify "$2^{commit}" 2>/dev/null) || { bad_base=$2; base=""; }
  fi
  [ -z "$base" ] || base_newest=$(newest_file "$base")
else
  for ref in refs/remotes/origin/dev refs/remotes/upstream/dev; do
    sha=$(git rev-parse -q --verify "$ref") || continue
    f=$(newest_file "$sha")
    [ -n "$f" ] || continue
    if [ -z "$base_newest" ] || [ "$(stamp "$f")" -gt "$(stamp "$base_newest")" ]; then
      base=$sha
      base_newest=$f
    fi
  done
fi
base_max=""
[ -z "$base_newest" ] || base_max=$(stamp "$base_newest")

# The migrations this commit, push or merge adds, one path per line.
new_files() {
  case $mode in
    staged) printf '%s\n' "$staged_new" ;;
    merged)
      [ -z "$base" ] || git -c core.quotePath=true diff --no-renames --diff-filter=A --name-only "$base...HEAD" -- \
        "$dir/*.sql" "$dir/*.concurrent.ts"
      ;;
    push)
      while read -r _ local_sha remote_ref _; do
        [ -n "$local_sha" ] && [ "$local_sha" != "$zero" ] || continue
        [ "$remote_ref" != refs/heads/dev ] || continue
        if [ -n "$base" ]; then
          git -c core.quotePath=true diff --no-renames --diff-filter=A --name-only "$base...$local_sha" -- \
            "$dir/*.sql" "$dir/*.concurrent.ts"
        else
          # No dev ref to diff against: the commits on no remote are the new ones.
          git -c core.quotePath=true log --no-renames --diff-filter=A --name-only --format= \
            "$local_sha" --not --remotes -- "$dir/*.sql" "$dir/*.concurrent.ts"
        fi
      done
      ;;
  esac
}

# "<kind> <seconds ahead> <file>" per finding, number first.
found=$(new_files | sort -u | while IFS= read -r f; do
  [ -n "$f" ] || continue
  valid_name "$f" || { printf 'invalid 0 %s\n' "$f"; continue; }
  # The base already runs this exact file (migrations are immutable): a merge of
  # dev, or a stage-fix branch that cherry-picks a dev fix, adds nothing new.
  if [ -n "$base" ] && git cat-file -e "$base:$f" 2>/dev/null; then continue; fi
  ts=$(stamp "$f")
  [ "$mode" = staged ] || [ -z "$base_max" ] || [ "$ts" -gt "$base_max" ] || printf 'order 0 %s\n' "$f"
  # --merged checks the clock on HEAD's whole tree below.
  [ "$mode" != merged ] || continue
  ahead=$(ahead_of_now "$ts" 2>/dev/null || true)
  is_int "$ahead" || { printf 'error 0 %s\n' "$f"; continue; }
  [ "$ahead" -le "$slack" ] || printf 'future %s %s\n' "$ahead" "$f"
done || true)
if [ "$mode" = merged ]; then
  found="$found
$(git -c core.quotePath=true ls-tree --name-only HEAD -- "$dir/" | sort -r | while IFS= read -r f; do
  valid_name "$f" || continue
  ahead=$(ahead_of_now "$(stamp "$f")" 2>/dev/null || true)
  is_int "$ahead" || { printf 'error 0 %s\n' "$f"; break; }
  # Newest first: the first stamp within the slack ends the scan.
  [ "$ahead" -gt "$slack" ] || break
  printf 'future %s %s\n' "$ahead" "$f"
done || true)"
fi

order=$(printf '%s\n' "$found" | sed -n 's/^order 0 /  /p')
future=$(printf '%s\n' "$found" | sed -n 's/^future //p')
broken=$(printf '%s\n' "$found" | sed -n 's/^error 0 /  /p')
invalid=$(printf '%s\n' "$found" | sed -n 's/^invalid 0 /  /p')

# A hook reports on stderr. CI reports on stdout, each header an annotation.
if [ "$mode" = merged ]; then exec 3>&1; where="the base's"; else exec 3>&2; where="dev's"; fi
header() {
  if [ "$mode" = merged ]; then printf '::error::%s\n' "$1" >&3; else printf 'migration-order: %s\n' "$1" >&3; fi
}
# "  <file> (<UTC time>, <h> h <m> min ahead)" for each "<seconds> <file>" line.
list_ahead() {
  printf '%s\n' "$1" | while read -r secs f; do
    is_int "$secs" || continue
    printf '  %s (%s, %s ahead)\n' "$f" "$(iso "$f")" "$(span "$secs")" >&3
  done
}

# When the base's newest stamp is ahead of UTC, a fresh date -u stamp sorts
# before it, and a stamp after it is in the future too. The fix is to wait.
base_ahead=""
[ -z "$order$future" ] || [ -z "$base_max" ] || base_ahead=$(ahead_of_now "$base_max" 2>/dev/null || true)
is_int "$base_ahead" && [ "$base_ahead" -gt 0 ] || base_ahead=""
# The fix for a refused stamp. Never a stamp after a base stamp that is ahead.
redate() {
  if [ -n "$base_ahead" ]; then
    printf '  %s newest migration is dated ahead of UTC: %s (%s, %s ahead).\n' \
      "$where" "$base_newest" "$(iso "$base_max")" "$(span "$base_ahead")" >&3
    printf '%s\n' "  Do not date a migration after it: that stamp is in the future too, and the block spreads." >&3
    printf '  Wait until %s, then re-date each from %s%s.\n' "$(iso "$base_max")" 'date -u +%Y%m%d%H%M%S000' "$1" >&3
  else
    printf '  Rename each to a fresh timestamp from %s (or pnpm migrate:create), never from local time%s.\n' \
      'date -u +%Y%m%d%H%M%S000' "$1" >&3
  fi
}

# On dev and on the release pull request a database may have applied the files.
applied=""
[ "$mode" != merged ] || [ "${MIGRATION_ORDER_APPLIED:-}" != true ] || applied=1

status=0
if [ "$mode" = push ] && [ -z "$base" ]; then
  echo "migration-order: no origin/dev or upstream/dev ref with migrations: order check skipped, clock check run." >&2
  echo "  Fetch the canonical dev branch (git fetch <kortix-ai/CompanyOS remote> dev) so the order check can run." >&2
fi
if [ -n "$bad_base" ]; then
  header "the base $bad_base is not a commit in this clone (a force-push or a new branch), so the order check cannot run."
  tip=$(git rev-parse HEAD)
  if [ "$bad_base" = "$zero" ]; then
    printf '  The clock check ran. The push created the branch, so check its order against dev by hand: sh scripts/check-migration-order.sh --head %s\n' \
      "$tip" >&3
  else
    printf '  The clock check ran, and a re-run fails the same way. To check the order, run sh scripts/check-migration-order.sh --merged %s on a checkout of %s, in a clone that has %s (the clone that force-pushed still has it).\n' \
      "$bad_base" "$tip" "$bad_base" >&3
  fi
  status=1
elif [ "$mode" = merged ] && [ -z "$base" ]; then
  echo "migration-order: no base commit (a manual run): order check skipped, clock check run." >&3
fi
if [ -n "$order" ]; then
  header "these new migrations sort at or before $where newest migration, $base_newest ($(iso "$base_max")):"
  printf '%s\n' "$order" >&3
  echo "  checkOrder on dev, staging and prod refuses them, and the deploy stops at migrate." >&3
  [ "$mode" != merged ] || redate ", in a new pull request"
  status=1
fi
if [ -n "$future" ] && [ -n "$applied" ]; then
  last=$(iso "$(printf '%s\n' "$future" | head -n 1 | cut -d ' ' -f 2)")
  header "these migrations are dated more than 5 minutes ahead of UTC (now $(now_iso)). Do not rename them. Re-run this job after $last."
  list_ahead "$future"
  echo "  Do not rename a merged migration: a database may have applied it, a rename is a delete plus an add, and a missing applied file fails every later migrate." >&3
  echo "  Until $last, no branch can merge a migration: a new one must sort after it, and a stamp that does is in the future too." >&3
  echo "  Wait until $last, then re-run this job." >&3
  status=1
elif [ -n "$future" ] && [ "$mode" = merged ]; then
  # A manual run on another branch: a future file there may be its own.
  header "these migrations are dated more than 5 minutes ahead of UTC (now $(now_iso)):"
  list_ahead "$future"
  echo "  Every later migration must sort after them, so no other branch can merge a migration until then." >&3
  echo "  Do not rename a file that dev has: a database may have applied it. Wait until its time, then run this check again." >&3
  echo "  Re-date a file that only this branch has from date -u +%Y%m%d%H%M%S000." >&3
  status=1
elif [ -n "$future" ]; then
  header "these new migrations are dated more than 5 minutes ahead of UTC (now $(now_iso)):"
  list_ahead "$future"
  echo "  Every later migration must sort after them, so no other branch can merge a migration until then." >&3
  status=1
fi
if [ "$mode" != merged ] && [ -n "$order$future" ]; then
  redate ""
  [ -z "$future" ] || echo "  A refused file that dev already has means your dev ref is stale or missing: run git fetch origin dev, then retry." >&3
fi
if [ -n "$invalid" ]; then
  header "invalid migration file name (need $dir/<17 digits>_<slug>.sql or .concurrent.ts, slug [A-Za-z0-9][A-Za-z0-9_-]*):"
  # Backstop: git quotes control bytes, so this is printable ASCII already. Show
  # any other byte as ? so a file name never writes a terminal control byte.
  printf '%s\n' "$invalid" | tr -c '[:print:]\n' '?' >&3
  status=1
fi
if [ -n "$broken" ]; then
  header "could not compute the UTC time of these migrations (is awk working?):"
  printf '%s\n' "$broken" >&3
  status=1
fi
if [ "$mode" = merged ] && [ "$status" -eq 0 ]; then
  if [ -n "$base" ]; then
    echo "OK: no migration on HEAD is dated more than 5 minutes ahead of UTC (now $(now_iso)), and each one added since $(git rev-parse --short "$base") sorts after the newest before it."
  else
    echo "OK: no migration on HEAD is dated more than 5 minutes ahead of UTC (now $(now_iso))."
  fi
fi
exit $status
