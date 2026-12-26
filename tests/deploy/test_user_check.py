import contextlib
import http.client
import importlib.util
import io
import json
import re
import tempfile
import unittest
import urllib.parse
from email.message import Message
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("user_check", REPO / "deploy/server/user-check.py")
user_check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(user_check)

ORIGIN = "https://mcp.example.org"


class UserCheckTest(unittest.TestCase):
    def test_renews_its_token_during_a_long_wait_and_keeps_each_refresh_token(self):
        now = [1000.0]
        used = []

        def request(url, data=None, headers=None, method=None, timeout=60):
            reply = Message()
            reply["Content-Type"] = "application/json"
            if "/.well-known/" in url:
                body = {"authorization_servers": [ORIGIN], "token_endpoint": f"{ORIGIN}/token"}
            elif url == f"{ORIGIN}/token":
                # A refresh token works once.
                self.assertIn(f"refresh_token=refresh-{len(used)}".encode(), data)
                used.append(now[0])
                body = {
                    "access_token": f"access-{len(used)}",
                    "refresh_token": f"refresh-{len(used)}",
                    "expires_in": 600,
                }
            else:
                self.assertEqual(headers["Authorization"], f"Bearer access-{len(used)}")
                self.assertLess(now[0] - used[-1], 600)
                body = {"jsonrpc": "2.0", "id": 1, "result": {"structuredContent": {}}}
            return 200, reply, json.dumps(body).encode()

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(user_check, "request", request),
            mock.patch.object(user_check.time, "time", lambda: now[0]),
        ):
            path = Path(temp) / "sso.json"
            session = user_check.Session(
                path, {"resource": f"{ORIGIN}/mcp", "refresh_token": "refresh-0"}
            )
            for _ in range(20):
                now[0] += 45
                session.call("wait_for_datasets", {})
            self.assertEqual(json.loads(path.read_text())["refresh_token"], f"refresh-{len(used)}")
        self.assertEqual(len(used), 3)

    def test_connects_with_the_address_the_browser_ends_on(self):
        printed = io.StringIO()
        sent = {}

        def token_request(resource, fields):
            sent.update(fields)
            return {"refresh_token": "refresh-0"}

        def paste():
            state = re.search(r"state=([\w-]+)", printed.getvalue()).group(1)
            return f"http://127.0.0.1/callback?code=the-code&state={state}\n"

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(
                user_check, "endpoints", lambda _: {"authorization_endpoint": f"{ORIGIN}/auth"}
            ),
            mock.patch.object(user_check, "token_request", token_request),
            mock.patch("builtins.input", paste),
            contextlib.redirect_stdout(printed),
        ):
            user_check.connect("sso", f"{ORIGIN}/mcp", Path(temp))
            saved = Path(temp) / "sso.json"
            self.assertEqual(json.loads(saved.read_text())["refresh_token"], "refresh-0")
            self.assertEqual(saved.stat().st_mode & 0o777, 0o600)
        self.assertEqual(sent["code"], "the-code")
        asked = urllib.parse.parse_qs(
            re.search(r"https://\S+/auth\?(\S+)", printed.getvalue()).group(1)
        )
        self.assertEqual(asked["redirect_uri"], [sent["redirect_uri"]])
        self.assertNotIn("refresh-0", printed.getvalue())

    def test_a_consumed_refresh_token_says_to_connect_again(self):
        def request(url, data=None, headers=None, method=None, timeout=60):
            if "/.well-known/" in url:
                body = {"authorization_servers": [ORIGIN], "token_endpoint": f"{ORIGIN}/token"}
                return 200, Message(), json.dumps(body).encode()
            return 400, Message(), b'{"error":"invalid_grant"}'

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(user_check, "request", request),
        ):
            path = Path(temp) / "sso.json"
            path.write_text(json.dumps({"resource": f"{ORIGIN}/mcp", "refresh_token": "used"}))
            self.assertEqual(
                user_check.check(path), "connection: the connection has ended; connect it again"
            )


REPLIES = {
    "get_galaxy_connections": {"connections": [{"instance": "usegalaxy"}]},
    "get_histories": {"histories": []},
    "create_history": {"data": {"id": "history"}},
    "start_file_upload": {"upload": {"url": f"{ORIGIN}/upload", "session_id": "session"}},
    "finish_file_upload": {"data": {"outputs": [{"id": "dataset"}]}},
    "wait_for_datasets": {"data": {"done": True, "failed": [], "missing": []}},
    "run_tool": {"data": {"toolRequestId": "run"}},
    "get_run_status": {"run": {"state": "completed", "jobs": {"failed": 0}}},
}


class AlertTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        for name in ("key", "sso"):
            (self.state / f"{name}.json").write_text(
                json.dumps({"resource": f"{ORIGIN}/mcp", "connected_at": 0})
            )
        self.errors = {"key": [], "sso": []}  # What the next tries of a connection raise.
        self.posts = []
        self.slack_exit = 0

        def session(path, connection):
            if self.errors[path.stem]:
                raise self.errors[path.stem].pop(0)
            return mock.Mock(call=lambda tool, arguments: REPLIES[tool])

        def post(command):
            color, _, connection = command[2:5]
            self.posts.append((connection.removeprefix("Connection="), color))
            return mock.Mock(returncode=self.slack_exit)

        self.sleep = mock.Mock()
        for target, name, value in (
            (user_check, "Session", session),
            (user_check, "request", lambda *_, **__: (204, Message(), b"")),
            (user_check.time, "sleep", self.sleep),
            (user_check.subprocess, "run", post),
        ):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def run_on(self, day):
        self.posts.clear()
        with (
            mock.patch.object(user_check.time, "time", lambda: day * 86400.0),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            user_check.run(self.state)
        return self.posts

    def test_reports_a_second_failure_and_the_recovery_once(self):
        cut_off = http.client.IncompleteRead(b"")
        self.assertEqual(self.run_on(1), [])
        self.errors["key"] = [cut_off]
        self.assertEqual(self.run_on(2), [])
        self.sleep.assert_called_once_with(user_check.RETRY_SECONDS)
        self.errors["key"] = [cut_off, cut_off]
        self.assertEqual(self.run_on(3), [("key", "red")])
        self.errors["key"] = [cut_off, cut_off]
        self.assertEqual(self.run_on(4), [])
        self.assertEqual(self.run_on(5), [("key", "green")])

    def test_one_failed_connection_does_not_stop_the_next(self):
        self.errors = {name: [ValueError(), ValueError()] for name in ("key", "sso")}
        self.assertEqual(self.run_on(1), [("key", "red"), ("sso", "red")])

    def test_warns_before_a_connection_ends_and_once_it_has(self):
        self.assertEqual(self.run_on(26), [])
        self.assertEqual(self.run_on(27), [("key", "amber"), ("sso", "amber")])
        self.assertEqual(self.run_on(29), [])
        self.assertEqual(self.run_on(30), [("key", "amber"), ("sso", "amber")])

    def test_a_post_slack_refuses_fails_the_run_and_is_sent_again(self):
        self.errors["key"] = [ValueError(), ValueError()]
        self.slack_exit = 1
        with self.assertRaises(SystemExit):
            self.run_on(1)
        self.slack_exit = 0
        self.errors["key"] = [ValueError(), ValueError()]
        self.assertEqual(self.run_on(2), [("key", "red")])


if __name__ == "__main__":
    unittest.main()
