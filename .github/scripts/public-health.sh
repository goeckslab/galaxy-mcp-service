#!/bin/bash
# Checks the public endpoints and the certificate of $PUBLIC_HOST and posts to Slack when the state
# differs from the state last delivered to Slack, which is in $STATE_FILE (up when missing). The
# file changes only after Slack accepted the post; the workflow then saves it. Fails only when a
# post fails.
set -uo pipefail

probe() {
  failed=
  for check in /readyz=200 /mcp=401 /.well-known/oauth-authorization-server=200; do
    local path=${check%=*} expected=${check#*=} code
    code=$(curl -s -o /dev/null --max-time 15 -w '%{http_code}' "https://$PUBLIC_HOST$path")
    [ "$code" = "$expected" ] || failed="$failed $path answered ${code/#000/no answer}, expected $expected;"
  done
}

probe
if [ -n "$failed" ]; then
  # One slow or failed answer must not page: check again first.
  sleep "${RETRY_SECONDS:-30}"
  probe
fi
delivered=$(cat "$STATE_FILE" 2> /dev/null || echo up)

# Caddy renews when a third of the lifetime is left (21 of 64 days), so this means it keeps failing.
min_days=10
ends=$(timeout 15 openssl s_client -connect "$PUBLIC_HOST:443" -servername "$PUBLIC_HOST" < /dev/null 2> /dev/null |
  openssl x509 -noout -enddate 2> /dev/null | cut -d= -f2)
if [ -n "$failed" ]; then state=down
elif [ -z "$ends" ]; then state=${delivered/down/up} # an unread certificate never raises or clears the warning
elif [ "$(date -d "$ends" +%s)" -lt "$(date -d "+$min_days days" +%s)" ]; then state=expiring
else state=up; fi
echo "Checks on $PUBLIC_HOST: ${failed:- all pass}. Certificate ends: ${ends:-unknown}. Last delivered alert: $delivered."
echo "| Host | State | Last delivered alert |
| --- | --- | --- |
| $PUBLIC_HOST | $state${failed:+:$failed} | $delivered |" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
[ "$state" != "$delivered" ] || exit 0

notify() { python3 deploy/server/notify-slack.py "$@"; }
if [ $state = down ]; then
  notify red "Galaxy MCP — DOWN" "Host=$PUBLIC_HOST" "Failed=$failed" || exit 1
elif [ $state = expiring ]; then
  notify amber "Galaxy MCP — certificate not renewed" "Host=$PUBLIC_HOST" "Certificate ends=$ends" "Checks=all three pass" || exit 1
else
  notify green "Galaxy MCP — recovered" "Host=$PUBLIC_HOST" "Certificate ends=${ends:-unknown}" "Checks=all three pass" || exit 1
fi
mkdir -p "$(dirname "$STATE_FILE")" && echo $state > "$STATE_FILE"
echo "changed=true" >> "${GITHUB_OUTPUT:-/dev/null}"
