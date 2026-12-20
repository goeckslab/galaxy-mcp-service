#!/usr/bin/env python3
"""Posts one alert to a Slack channel through an incoming webhook.

Usage: notify-slack.py LEVEL TITLE [NAME=VALUE ...]
LEVEL is red, amber, green (recovered) or success. Each NAME=VALUE becomes a field. Inside
GitHub Actions a "View run" link is added. Reads SLACK_WEBHOOK_URL and, for red alerts only,
SLACK_MENTION_USER_ID from the environment, and never prints them.
Exits 0 when Slack accepted the message; otherwise prints a warning and exits 1.
"""

import json
import os
import sys
import time
import urllib.request

LEVELS = {
    "red": ("#D93025", ":red_circle:"),
    "amber": ("#E08E00", ":warning:"),
    "green": ("#2E9B4F", ":large_green_circle:"),
    "success": ("#2E9B4F", ":white_check_mark:"),
}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would send the message somewhere else."""

    def redirect_request(self, *args):
        return None


def main(level, title, *pairs):
    url = os.environ["SLACK_WEBHOOK_URL"]
    if not url.startswith("https://hooks.slack.com/"):
        raise RuntimeError("SLACK_WEBHOOK_URL is not a Slack webhook")
    color, emoji = LEVELS[level]
    fields = [
        {"title": name, "value": value.strip().rstrip(";"), "short": len(value) < 40}
        for name, _, value in (pair.partition("=") for pair in pairs)
    ]
    fields.append(
        {
            "title": "Time",
            "value": time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime()),
            "short": True,
        }
    )
    text = f"{emoji} *{title}*"
    if os.environ.get("GITHUB_RUN_ID"):
        run = f"{os.environ['GITHUB_SERVER_URL']}/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ['GITHUB_RUN_ID']}"
        text += f"\n<{run}|View run>"
    mention = os.environ.get("SLACK_MENTION_USER_ID", "").strip()
    message = {
        "text": f"{emoji} {title}"
        + (f" <@{mention}>" if level == "red" and mention.isalnum() else ""),
        "attachments": [
            {
                "color": color,
                "fallback": title,
                "text": text,
                "fields": fields,
                "mrkdwn_in": ["text", "fields"],
            }
        ],
    }
    request = urllib.request.Request(
        url, data=json.dumps(message).encode(), headers={"Content-Type": "application/json"}
    )
    with urllib.request.build_opener(NoRedirect).open(request, timeout=15) as response:
        if response.read().strip() != b"ok":
            raise RuntimeError("Slack did not accept the message")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except Exception as error:  # noqa: BLE001 - report every failure the same quiet way
        reason = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        print(f"::warning::Slack notification not sent ({reason}).")
        sys.exit(1)
