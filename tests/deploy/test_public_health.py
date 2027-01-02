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
    "openssl": '[ "$1" = s_client ] || cat "$FAKE/enddate"',
    "python3": 'shift; echo "$*" >> "$FAKE/posts"',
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

    def run_check(self):
        """The Slack posts of one run."""
        posts = self.root / "posts"
        posts.unlink(missing_ok=True)
        subprocess.run(
            ["bash", SCRIPT],
            check=True,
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
        return posts.read_text() if posts.exists() else ""

    def test_warns_once_before_the_certificate_ends(self):
        self.certificate(days=11)
        self.assertEqual(self.run_check(), "")
        self.certificate(days=9)
        self.assertRegex(self.run_check(), r"^amber .*certificate not renewed.* Ends=\w+ \d+ ")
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


if __name__ == "__main__":
    unittest.main()
