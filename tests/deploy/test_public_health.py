"""Runs .github/scripts/public-health.sh with a fake server, certificate and Slack."""

import os
import subprocess
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / ".github/scripts/public-health.sh"
COMMANDS = {
    "curl": """[ -e "$FAKE/down" ] && { printf 502; exit; }
    case "${!#}" in */mcp) printf 401 ;; *) printf 200 ;; esac""",
    "openssl": """case "$*" in
      "s_client -connect mcp.example.org:443 -servername mcp.example.org") cat "$FAKE/enddate" ;;
      x509*) cat ;;
    esac""",
    "python3": 'shift; [ ! -e "$FAKE/slack-down" ] && echo "$*" >> "$FAKE/posts"',
}


class PublicHealthTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        for name, body in COMMANDS.items():
            (self.root / name).write_text(f"#!/bin/bash\n{body}\n")
            (self.root / name).chmod(0o755)

    def certificate(self, days):
        ends = datetime.now(UTC) + timedelta(days=days)
        (self.root / "enddate").write_text(f"notAfter={ends:%b %d %H:%M:%S %Y} GMT\n")

    def run_check(self, exit_code=0):
        """The Slack posts of one run."""
        posts = self.root / "posts"
        posts.unlink(missing_ok=True)
        run = subprocess.run(
            ["bash", SCRIPT],
            capture_output=True,
            timeout=20,
            env={
                "PATH": f"{self.root}:{os.environ['PATH']}",
                "FAKE": str(self.root),
                "STATE_FILE": str(self.root / "state/delivered"),
                "PUBLIC_HOST": "mcp.example.org",
                "RETRY_SECONDS": "0",
            },
        )
        self.assertEqual(run.returncode, exit_code)
        return posts.read_text() if posts.exists() else ""

    def test_warns_once_before_the_certificate_ends(self):
        self.certificate(days=11)
        self.assertEqual(self.run_check(), "")
        self.certificate(days=9)
        self.assertRegex(
            self.run_check(), r"^amber .*certificate not renewed.* Certificate ends=\w+ \d+ "
        )
        self.assertEqual(self.run_check(), "")
        self.certificate(days=64)
        self.assertRegex(self.run_check(), r"^green ")

    def test_an_outage_comes_before_the_certificate(self):
        self.certificate(days=9)
        self.run_check()
        (self.root / "down").touch()
        self.assertRegex(self.run_check(), r"^red .*DOWN")

    def test_an_unread_certificate_changes_nothing(self):
        (self.root / "enddate").touch()
        self.assertEqual(self.run_check(), "")
        self.certificate(days=9)
        self.run_check()
        (self.root / "enddate").write_text("")
        self.assertEqual(self.run_check(), "")

    def test_a_warning_that_slack_refused_is_sent_again(self):
        self.certificate(days=9)
        (self.root / "slack-down").touch()
        self.assertEqual(self.run_check(exit_code=1), "")
        (self.root / "slack-down").unlink()
        self.assertRegex(self.run_check(), r"^amber ")


if __name__ == "__main__":
    unittest.main()
