# TOOL RELIEF: stop the agent's tool commands on a box whose daemon is silent.
#
# Runs as root over provider exec, as `bash -c <this file>`, on a box that may
# be thrashing. Every fork there costs seconds, and provider exec runs in the
# same throttled cgroup as the workload: a first version that forked ~10
# processes per command timed out after 60 s on a starved dev box without
# killing anything. So nothing below forks before the kill: /proc is read with
# `read`, and `kill` is a builtin.
#
# A tool command is a process group led by a `bash`/`sh` child of the daemon:
# the bash tool spawns each command detached, so the shell leads its own group
# and its background jobs (`cmd &`) stay in it. Claude Code and every other
# daemon child are left alone. The daemon is matched by process NAME, never by
# command line (`bash -c` carries this text, so a pattern would match itself).
#
# Output: one JSON line right after the kill, so a timed-out exec still returns
# it in its partial stdout, then a second line with memory after 2 s.
# `mem_available_kb_after` is -1 in the first line (not measured yet).
set -u
kb() { local k v _; R=0; while read -r k v _; do [ "$k" = "$1:" ] && { R=$v; return; }; done < /proc/meminfo; }
report() {
  printf '{"relief":1,"groups":%d,"processes":%d,"mem_available_kb_before":%d,"mem_available_kb_after":%d,"swap_free_kb_after":%d}\n' \
    "$groups" "$procs" "$before" "$1" "$2"
}

kb MemAvailable; before=$R
pids=(/proc/[0-9]*)
set -f
declare -A comm=() ppid=() members=() daemon=()
for p in "${pids[@]}"; do
  pid=${p#/proc/}
  read -r c 2>/dev/null < "$p/comm" || continue
  read -r st 2>/dev/null < "$p/stat" || continue
  # Fields after "(comm) ": state ppid pgrp ...
  set -- ${st##*) }
  comm[$pid]=$c
  ppid[$pid]=$2
  members[$3]=$(( ${members[$3]:-0} + 1 ))
  case "$c" in kortix-agent|agent.current|agent.prev|agent.next) daemon[$pid]=1 ;; esac
done

groups=0; procs=0
for pid in "${!ppid[@]}"; do
  [ -n "${daemon[${ppid[$pid]}]:-}" ] || continue
  case "${comm[$pid]}" in bash|sh) ;; *) continue ;; esac
  # Only a shell that leads its own group: killing the group never reaches the daemon.
  [ -n "${members[$pid]:-}" ] || continue
  kill -KILL -- "-$pid" 2>/dev/null && { groups=$((groups + 1)); procs=$((procs + ${members[$pid]})); }
done

kb SwapFree
report -1 "$R"
[ "$groups" -gt 0 ] || exit 0
sleep 2
kb MemAvailable; after=$R
kb SwapFree
report "$after" "$R"
