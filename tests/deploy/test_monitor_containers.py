"""Runs deploy/server/monitor.sh with fake docker and curl commands."""

import os
import shutil
import subprocess
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

MONITOR = Path(__file__).resolve().parents[2] / "deploy/server/monitor.sh"
SERVICES = ["proxy", "mcp", "broker", "postgres"]
COMMANDS = {
    # "ps" lists the containers, "ps --quiet" their ids; "inspect" gives service, restarts, start.
    "docker": """[ -e "$FAKE/hangs" ] && sleep 60
    case "$*" in
      *--quiet*) echo id ;;
      ps*) cat "$FAKE/ps" ;;
      inspect*) cat "$FAKE/inspect" ;;
    esac""",
    # Every time limit is one second here.
    "timeout": f'shift; exec {shutil.which("timeout")} 1 "$@"',
    "curl": "exit 1",
}


class MonitorTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        for name, body in COMMANDS.items():
            (self.root / name).write_text(f"#!/bin/bash\n{body}\n")
            (self.root / name).chmod(0o755)
        shutil.copy(MONITOR, self.root)
        (self.root / "notify-slack.py").write_text(
            "import os, sys\nopen(os.environ['FAKE'] + '/posts', 'a').write(' '.join(sys.argv[1:]) + '\\n')\n"
        )
        self.containers()

    def containers(self, state="running", restarts=0, minutes_up=60):
        """All four services are up for hours; mcp is as given."""
        started = datetime.now(UTC) - timedelta(minutes=minutes_up)
        (self.root / "ps").write_text(
            "".join(
                f"{name}|{state if name == 'mcp' else 'running'}|Up (healthy)\n"
                for name in SERVICES
            )
        )
        (self.root / "inspect").write_text(
            "".join(
                f"{name} {restarts if name == 'mcp' else 0} {started:%Y-%m-%dT%H:%M:%S.123456789Z}\n"
                for name in SERVICES
            )
        )

    def run_monitor(self):
        """The Slack posts of one run."""
        posts = self.root / "posts"
        posts.unlink(missing_ok=True)
        subprocess.run(
            ["bash", self.root / "monitor.sh"],
            check=True,
            capture_output=True,
            timeout=20,
            env={
                "PATH": f"{self.root}:{os.environ['PATH']}",
                "FAKE": str(self.root),
                "STATE_DIRECTORY": str(self.root),
                "SERVER_NAME": "test",
                "PUBLIC_REPOSITORY": "example/example",
                "MIN_DISK_FREE_PCT": "0",
                "MIN_MEMORY_AVAILABLE_MIB": "0",
                "MAX_PUBLIC_CHECK_MINUTES": "60",
                "MAX_USER_CHECK_HOURS": "0",
                "MAX_DEPLOY_MINUTES": "30",
                "RETRY_SECONDS": "0",
            },
        )
        return posts.read_text() if posts.exists() else ""

    def test_reports_a_crash_that_docker_already_repaired_once(self):
        self.assertEqual(self.run_monitor(), "")
        self.containers(restarts=1, minutes_up=14)
        self.assertRegex(self.run_monitor(), r"^amber .* mcp crashed and was restarted")
        self.assertEqual(self.run_monitor(), "")
        self.containers(restarts=1, minutes_up=29)
        self.assertRegex(self.run_monitor(), r"^green ")

    def test_says_nothing_after_a_release(self):
        self.containers(restarts=0, minutes_up=1)
        self.assertEqual(self.run_monitor(), "")

    def test_reports_a_stopped_service(self):
        self.containers(state="exited")
        self.assertRegex(self.run_monitor(), r"^red .* mcp exited")

    def test_reports_a_docker_that_does_not_answer(self):
        (self.root / "hangs").touch()
        self.assertRegex(self.run_monitor(), r"^red .*Docker does not answer")


if __name__ == "__main__":
    unittest.main()
