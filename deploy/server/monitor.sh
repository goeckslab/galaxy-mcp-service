#!/bin/bash
# Checks this server and posts to Slack when the alert level changes. Run as root by the systemd
# timer galaxy-mcp-monitor.timer; settings come from /etc/galaxy-mcp/monitor.env and slack.env.
#   red    a Compose service is missing, stopped or unhealthy, or Docker does not answer
#   amber  a service that crashed and was restarted, low disk or memory, a deploy running too long
#          or left unfinished, or no successful run of the public health workflow, or no call from
#          the user check, for too long
#   ok     none of these
# The level last delivered to Slack is in $STATE_DIRECTORY/delivered. It changes only after Slack
# accepted the post, so a failed post is retried on the next run.
# Usage: monitor.sh [--test]. --test posts the current level once, fails if Slack refuses, and
# leaves the delivered level alone.
set -uo pipefail
here=$(dirname "$0")
delivered_file=${STATE_DIRECTORY:-/var/lib/galaxy-mcp-monitor}/delivered
test_mode=${1:-}
# The timer's 15 minutes, its random delay and some margin, so that no restart falls between two runs.
RESTART_WINDOW_SECONDS=1200

check() {
  red= amber=
  local status line count state detail service
  if ! status=$(timeout 30 docker ps --all --filter label=com.docker.compose.project=galaxy-mcp \
      --format '{{.Label "com.docker.compose.service"}}|{{.State}}|{{.Status}}' 2> /dev/null); then
    red=" Docker does not answer;"
  else
    for service in proxy mcp broker postgres; do
      line=$(grep "^$service|" <<< "$status")
      count=$(grep -c . <<< "$line")
      if [ "$count" = 0 ]; then red="$red $service missing;"; continue; fi
      if [ "$count" != 1 ]; then red="$red $service has $count containers;"; continue; fi
      IFS='|' read -r _ state detail <<< "$line"
      if [ "$state" != running ]; then red="$red $service $state;"
      elif [ $service != proxy ] && [[ "$detail" != *"(healthy)"* ]]; then red="$red $service not healthy;"; fi
    done
  fi

  # Docker restarts a crashed service within seconds, so the check above rarely sees it, although
  # every call it was answering was lost. A release or a restart by hand sets RestartCount to 0.
  local restarts started
  while read -r service restarts started; do
    if [ "$restarts" -gt 0 ] && [ $(($(date +%s) - $(date -d "$started" +%s))) -lt $RESTART_WINDOW_SECONDS ]; then
      amber="$amber $service crashed and was restarted (restarts: $restarts);"
    fi
  done < <(timeout 30 docker ps --quiet --filter label=com.docker.compose.project=galaxy-mcp 2> /dev/null |
    xargs --no-run-if-empty timeout 30 docker inspect --format \
      '{{index .Config.Labels "com.docker.compose.service"}} {{.RestartCount}} {{.State.StartedAt}}' 2> /dev/null)

  local disk memory
  disk=$(df --output=pcent / /var/lib/docker 2> /dev/null | awk 'NR > 1 {gsub("%", ""); print 100 - $1}' | sort -n | head -n 1)
  memory=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo)
  if [ -z "$disk" ]; then amber="$amber disk space unreadable;"
  elif [ "$disk" -lt "$MIN_DISK_FREE_PCT" ]; then amber="$amber disk $disk% free (min $MIN_DISK_FREE_PCT%);"; fi
  if [ -z "$memory" ]; then amber="$amber memory unreadable;"
  elif [ "$memory" -lt "$MIN_MEMORY_AVAILABLE_MIB" ]; then amber="$amber memory $memory MiB available (min $MIN_MEMORY_AVAILABLE_MIB MiB);"; fi
  resources="disk ${disk:-?}% free, memory ${memory:-?} MiB available"

  # The public check runs elsewhere; make sure it still runs. GitHub turns off schedules after 60
  # days without activity. An unreadable answer (GitHub down, rate limit) is not an alert.
  local last age
  last=$(curl -fsS --max-time 15 -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$PUBLIC_REPOSITORY/actions/workflows/public-health.yml/runs?status=success&per_page=1" 2> /dev/null |
    python3 -c 'import json, sys; runs = json.load(sys.stdin)["workflow_runs"]; print(runs[0]["updated_at"] if runs else "never")' 2> /dev/null) || last=
  if [ "$last" = never ]; then amber="$amber the public health check never ran;"
  elif [ -n "$last" ]; then
    age=$(( ($(date +%s) - $(date -d "$last" +%s)) / 60 ))
    [ "$age" -le "$MAX_PUBLIC_CHECK_MINUTES" ] || amber="$amber no public health check for $age min;"
  fi
  # The user check runs elsewhere too, and reports what it finds. The service keeps the time of its
  # last call. Before the first one there is nothing to miss.
  if [ "$MAX_USER_CHECK_HOURS" != 0 ] && last=$(stat -c %Y "$USER_CHECK_FILE" 2> /dev/null); then
    age=$(( ($(date +%s) - last) / 3600 ))
    [ "$age" -lt "$MAX_USER_CHECK_HOURS" ] || amber="$amber no call from the user check for $age h (is its machine up, and can it connect and post to Slack?);"
  fi
  if [ -n "$deploy_age" ]; then amber="$amber a deploy has run for $deploy_age min;"
  elif [ -n "$unfinished" ]; then amber="$amber $unfinished;"; fi

  if [ -n "$red" ]; then level=red; elif [ -n "$amber" ]; then level=amber; else level=ok; fi
}

# A deploy holds this lock while it switches images: check nothing meanwhile, unless it is slow.
# Without the lock, a transaction with no outcome was killed and blocks releases.
deploys=/var/lib/galaxy-mcp-deploy
deploy_age= unfinished=
if [ -e $deploys/lock ] && ! flock --nonblock --shared $deploys/lock true; then
  deploy_age=$(( ($(date +%s) - $(stat -c %Y $deploys/lock)) / 60 ))
  if [ "$deploy_age" -lt "$MAX_DEPLOY_MINUTES" ] && [ -z "$test_mode" ]; then echo "A deploy runs; nothing checked."; exit 0; fi
elif [ -e $deploys/transaction.json ]; then
  unfinished=$(python3 -c 'import json, sys
t = json.load(open(sys.argv[1]))
if t.get("outcome") not in ("released", "restored", "rolled-back"):
    print("the %s of %s did not finish (run rollback %s)" % (t["action"], t["tag"], t["tag"]))' $deploys/transaction.json 2> /dev/null) ||
    unfinished="the deploy record is unreadable"
fi

check
if [ $level != ok ] && [ -z "$test_mode" ]; then
  # One slow answer must not page: check again first.
  sleep "$RETRY_SECONDS"
  check
fi
echo "Level $level. Containers:${red:- all healthy} Resources: $resources.${amber:+ Warnings:$amber}"

notify() { python3 "$here/notify-slack.py" "$@" "Host=$SERVER_NAME"; }
containers="${red:- all healthy}"
if [ -n "$test_mode" ]; then
  notify success "Galaxy MCP server monitor installed" "Level=$level" "Containers=$containers" "Resources=$resources"
  exit
fi
delivered=$(cat "$delivered_file" 2> /dev/null || echo ok)
[ "$level" != "$delivered" ] || exit 0
case $level in
  red) notify red "Galaxy MCP server — DOWN" "Containers=$containers" "Warnings=${amber:- none}" ;;
  amber) notify amber "Galaxy MCP server — warning" "Warnings=$amber" "Resources=$resources" ;;
  ok) notify green "Galaxy MCP server — recovered" "Containers=$containers" "Resources=$resources" ;;
esac || exit 0
echo "$level" > "$delivered_file.new" && mv -f "$delivered_file.new" "$delivered_file"
