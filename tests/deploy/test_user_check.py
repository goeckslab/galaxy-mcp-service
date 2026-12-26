import importlib.util
import json
import tempfile
import unittest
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


if __name__ == "__main__":
    unittest.main()
