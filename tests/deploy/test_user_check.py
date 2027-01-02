import contextlib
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
                body = {"jsonrpc": "2.0", "id": 1, "result": {"content": [{"text": "{}"}]}}
            return 200, reply, json.dumps(body).encode()

        with (
            mock.patch.object(user_check, "request", request),
            mock.patch.object(user_check.time, "time", lambda: now[0]),
        ):
            kept = []
            session = user_check.Session(f"{ORIGIN}/mcp", "refresh-0", kept.append)
            for _ in range(20):
                now[0] += 45
                session.call("wait_for_datasets")
        self.assertEqual(kept, ["refresh-1", "refresh-2", "refresh-3"])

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
            mock.patch.object(user_check, "request", request),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            failures = user_check.check({"resource": f"{ORIGIN}/mcp", "refresh_token": "used"})
        self.assertEqual(list(failures), ["connection"])
        self.assertIn("connect it again", str(failures["connection"]))

    def test_a_failed_check_leaves_out_only_those_that_need_it(self):
        ran = []

        def step(name, error=None):
            def go(visit):
                ran.append(name)
                if error:
                    raise error

            return go

        checks = (
            ("connection", ("connecting",), step("connection")),
            ("upload", ("connection",), step("upload", KeyError("outputs"))),
            ("tool run", ("upload",), step("tool run")),
            ("workflow", ("connection",), step("workflow")),
        )
        disconnect = (("disconnecting", ("connection",), step("disconnecting")),)
        with (
            mock.patch.multiple(
                user_check,
                CONNECT_CHECKS=(("connecting", (), step("connecting")),),
                CHECKS=checks,
                DISCONNECT_CHECKS=disconnect,
            ),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            failures = user_check.check({"resource": f"{ORIGIN}/mcp", "site": "us", "key": "k"})
        self.assertEqual(ran, ["connecting", "connection", "upload", "workflow", "disconnecting"])
        self.assertEqual(
            {name: str(error) for name, error in failures.items()},
            {"upload": "KeyError: 'outputs'"},
        )

    def test_the_key_goes_only_to_the_site_that_showed_the_form(self):
        form = (
            '<form action="{}"><input name="csrf" type="hidden" value="a&amp;b">'
            '<input name="site.us" type="checkbox"><input name="method.us" type="radio">'
            '<input name="api_key.us" type="password"><button>Connect Galaxy</button></form>'
        )
        posted = []

        def request(url, data=None, headers=None, method=None, timeout=60, opener=None):
            posted.append((url, dict(urllib.parse.parse_qsl(data.decode())), headers["Origin"]))
            return 200, Message(), b""

        browser = user_check.Browser()
        with mock.patch.object(user_check, "request", request):
            for action in ("/interaction/1", "https://elsewhere.example/take"):
                page = user_check.Page(f"{ORIGIN}/interaction/1", 200, form.format(action))
                fields = user_check.choose(page.form("Connect Galaxy"), "us", "the-key")
                with (
                    self.assertRaises(user_check.CheckFailed)
                    if "elsewhere" in action
                    else contextlib.nullcontext()
                ):
                    browser.submit(page, "Connect Galaxy", **fields)
        fields = {"csrf": "a&b", "site.us": "yes", "method.us": "key", "api_key.us": "the-key"}
        self.assertEqual(posted, [(f"{ORIGIN}/interaction/1", fields, ORIGIN)])


class QueueTest(unittest.TestCase):
    """What Galaxy has not finished in time is slow, not broken."""

    def visit(self, reply):
        return mock.Mock(session=mock.Mock(call=lambda tool, **_: reply), deadline=0)

    def test_datasets_still_waiting_at_the_deadline(self):
        with self.assertRaises(user_check.StillProcessing):
            user_check.wait(self.visit({"done": False, "datasets": []}), "dataset")

    def test_a_dataset_that_failed(self):
        reply = {"done": True, "datasets": [{"state": "error"}]}
        with self.assertRaises(user_check.CheckFailed) as caught:
            user_check.wait(self.visit(reply), "dataset")
        self.assertNotIsInstance(caught.exception, user_check.StillProcessing)

    def test_a_run_galaxy_has_accepted_but_not_started(self):
        with self.assertRaises(user_check.StillProcessing):
            user_check.run_tool(self.visit({"incomplete": True, "outputs": []}), "cat1", {})


def failed(*names, kind=user_check.CheckFailed):
    return {name: kind("why") for name in names}


class AlertTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        (self.state / "key.json").write_text(json.dumps({"resource": ORIGIN, "key": "k"}))
        (self.state / "sso.json").write_text(
            json.dumps({"resource": ORIGIN, "refresh_token": "r", "connected_at": 0})
        )
        self.failures = {"key": [], "sso": []}  # What the next tries of a connection find.
        self.posts = []
        self.slack_exit = 0

        def check(connection, keep):
            found = self.failures["key" if "key" in connection else "sso"]
            return found.pop(0) if found else {}

        def post(command):
            color, _, connection = command[2:5]
            self.posts.append((connection.removeprefix("Connection="), color))
            return mock.Mock(returncode=self.slack_exit)

        self.sleep = mock.Mock()
        for target, name, value in (
            (user_check, "check", check),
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
        self.assertEqual(self.run_on(1), [])
        self.failures["key"] = [failed("tool run")]
        self.assertEqual(self.run_on(2), [])
        self.sleep.assert_called_once_with(user_check.RETRY_SECONDS)
        self.failures["key"] = [failed("tool run")] * 2
        self.assertEqual(self.run_on(3), [("key", "red")])
        self.failures["key"] = [failed("tool run")] * 2
        self.assertEqual(self.run_on(4), [])
        self.assertEqual(self.run_on(5), [("key", "green")])

    def test_reports_what_breaks_while_something_else_is_broken(self):
        self.failures["key"] = [failed("tool run")] * 2
        self.assertEqual(self.run_on(1), [("key", "red")])
        self.failures["key"] = [failed("tool run", "connecting")] * 2
        self.assertEqual(self.run_on(2), [("key", "red")])
        self.failures["key"] = [failed("connecting")] * 2
        self.assertEqual(self.run_on(3), [])
        self.failures["key"] = [failed("tool run", "connecting")] * 2
        self.assertEqual(self.run_on(4), [("key", "red")])

    def test_a_long_queue_is_amber_and_not_tried_again(self):
        slow = failed("tool run", kind=user_check.StillProcessing)
        self.failures["key"] = [slow]
        self.assertEqual(self.run_on(1), [("key", "amber")])
        self.sleep.assert_not_called()
        self.failures["key"] = [{**slow, **failed("connecting")}] * 2
        self.assertEqual(self.run_on(2), [("key", "red")])

    def test_one_failed_connection_does_not_stop_the_next(self):
        self.failures = {name: [failed("history")] * 2 for name in ("key", "sso")}
        self.assertEqual(self.run_on(1), [("key", "red"), ("sso", "red")])

    def test_warns_before_a_sign_in_ends_and_once_it_has(self):
        self.assertEqual(self.run_on(26), [])
        self.assertEqual(self.run_on(27), [("sso", "amber")])
        self.assertEqual(self.run_on(29), [])
        self.assertEqual(self.run_on(30), [("sso", "amber")])

    def test_after_a_refused_post_nothing_is_checked_until_slack_takes_one(self):
        self.failures["key"] = [failed("history")] * 4
        self.slack_exit = 1
        for day in (1, 2):
            with self.assertRaises(SystemExit):
                self.run_on(day)
            self.assertEqual(len(self.failures["key"]), 2)
        self.slack_exit = 0
        again = ("Detail=its last post was refused", "amber")
        self.assertEqual(self.run_on(3), [again, ("key", "red")])
        self.assertEqual(self.run_on(4), [("key", "green")])


if __name__ == "__main__":
    unittest.main()
