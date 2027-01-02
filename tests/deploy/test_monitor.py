"""Tests that deploy/server/monitor.sh notices when the user check, on another machine, stops."""

import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

MONITOR = Path(__file__).resolve().parents[2] / "deploy/server/monitor.sh"
FAKES = {
    # With --quiet the monitor asks for the containers' ids, to count their restarts: none here.
    "docker": """#!/bin/sh
case "$*" in *--quiet*) exit ;; esac
for service in proxy mcp broker postgres; do echo "$service|running|Up 1 hour (healthy)"; done
""",
    # GitHub does not answer, which is no alert.
    "curl": "#!/bin/sh\nexit 1\n",
}


class UserCheckAgeTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.last_call = self.folder / "user-check"
        for name, text in FAKES.items():
            (self.folder / name).write_text(text)
            (self.folder / name).chmod(0o755)

    def level(self, hours="26"):
        """What the monitor prints; no Slack webhook is set, so nothing is posted."""
        settings = {
            "PATH": f"{self.folder}:{os.environ['PATH']}",
            "STATE_DIRECTORY": str(self.folder),
            "SERVER_NAME": "test",
            "PUBLIC_REPOSITORY": "example/example",
            "MIN_DISK_FREE_PCT": "0",
            "MIN_MEMORY_AVAILABLE_MIB": "0",
            "RETRY_SECONDS": "0",
            "MAX_DEPLOY_MINUTES": "30",
            "MAX_PUBLIC_CHECK_MINUTES": "60",
            "MAX_USER_CHECK_HOURS": hours,
            "USER_CHECK_FILE": str(self.last_call),
        }
        done = subprocess.run(["bash", MONITOR], env=settings, capture_output=True, text=True)
        return done.stdout.splitlines()[0]

    def called(self, hours_ago):
        self.last_call.touch()
        then = time.time() - hours_ago * 3600
        os.utime(self.last_call, (then, then))

    def test_a_check_that_came_within_the_day(self):
        self.called(25)
        self.assertRegex(self.level(), "^Level ok.")

    def test_a_check_that_stopped(self):
        self.called(27)
        self.assertRegex(self.level(), "^Level amber.*no call from the user check for 27 h")

    def test_no_check_expected(self):
        self.assertRegex(self.level(), "^Level ok.")  # none has come yet
        self.called(27)
        self.assertRegex(self.level(hours="0"), "^Level ok.")
