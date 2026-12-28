"""Print usage counts from the service's usage directory (USAGE_DIR); see apps/service/src/usage.ts.

On the Lightsail host the directory is the usage-data volume:

    sudo python3 -B deploy/usage-report.py /var/lib/docker/volumes/galaxy-mcp_usage-data/_data

Prints numbers only. The hashes it counts are never printed.
"""

import argparse
import json
from collections import Counter
from datetime import date, timedelta
from pathlib import Path

APPS = [
    ("https://claude.ai/", "Claude"),
    ("https://chatgpt.com/", "ChatGPT/Codex"),
    ("https://vscode.dev/", "VS Code"),
    ("galaxy-gemini-cli", "Gemini CLI"),
    ("galaxy-gemini", "Gemini"),
    ("galaxy-claude", "Claude (registered)"),
]


def app_name(client):
    return next((name for prefix, name in APPS if client.startswith(prefix)), client or "unknown")


def lines(path):
    return [line for line in path.read_text().splitlines() if line] if path.exists() else []


def entries(path):
    """Closed periods; a period closed twice (a call at midnight) has its counts added."""
    merged = {}
    for entry in map(json.loads, lines(path)):
        total = merged.setdefault(entry["period"], {"users": 0, "new_users": 0})
        total["users"] += entry["users"]
        total["new_users"] += entry.get("new_users", 0)
    return merged


def report(root, days):
    root = Path(root)
    active = {path.name: set(lines(path)) for path in (root / "active").glob("*.txt")}
    seen = set(lines(root / "seen.txt"))
    open_hashes = set().union(*active.values()) if active else set()
    daily, monthly = entries(root / "days.jsonl"), entries(root / "months.jsonl")
    out = [f"Users so far: {len(seen | open_hashes)}"]

    for name, hashes in active.items():
        if name.startswith("day-"):
            daily[name[4:14]] = {
                "users": len(hashes),
                "new_users": len(hashes - seen),
                "open": True,
            }
    for name, hashes in active.items():
        if name.startswith("month-"):
            monthly[name[6:13]] = {"users": len(hashes), "open": True}

    out.append("\nMonth     users  new")
    for month, value in sorted(monthly.items()):
        new = sum(v["new_users"] for period, v in daily.items() if period.startswith(month))
        out.append(
            f"{month}  {value['users']:>5}  {new:>3}" + ("  (so far)" if value.get("open") else "")
        )

    since = (date.today() - timedelta(days=days - 1)).isoformat()
    out.append(f"\nDay         users  new   (last {days} days)")
    for day, value in sorted(daily.items()):
        if day >= since:
            out.append(
                f"{day}  {value['users']:>5}  {value['new_users']:>3}"
                + ("  (so far)" if value.get("open") else "")
            )

    calls, errors, apps, sites = Counter(), Counter(), Counter(), Counter()
    for path in sorted((root / "calls").glob("*.jsonl")):
        if path.stem < since:
            continue
        for call in map(json.loads, lines(path)):
            calls[call["tool"]] += 1
            errors[call["tool"]] += not call["ok"]
            apps[app_name(call["client"])] += 1
            sites[call["site"] or "(none)"] += 1
    out.append(f"\nTool calls, last {days} days: {sum(calls.values())}")
    out.append(f"{'tool':<32} {'calls':>6} {'errors':>6}")
    for tool, count in calls.most_common():
        out.append(f"{tool:<32} {count:>6} {errors[tool]:>6}")
    out.append("\nBy app:  " + ", ".join(f"{name} {count}" for name, count in apps.most_common()))
    out.append("By site: " + ", ".join(f"{name} {count}" for name, count in sites.most_common()))
    return "\n".join(out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("dir", help="the usage directory")
    parser.add_argument(
        "--days", type=int, default=30, help="window for daily rows and tool calls (default 30)"
    )
    arguments = parser.parse_args()
    print(report(arguments.dir, arguments.days))
