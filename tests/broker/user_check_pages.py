"""Runs the user check's page checks against the broker of user-check.test.ts."""

import base64
import importlib.util
import json
import sys
import urllib.parse
from pathlib import Path
from types import SimpleNamespace

path = Path(__file__).resolve().parents[2] / "deploy/server/user-check.py"
spec = importlib.util.spec_from_file_location("user_check", path)
user_check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(user_check)

given = json.load(sys.stdin)
issuer = given["issuer"]
user_check.endpoints = lambda resource: {
    "authorization_endpoint": f"{issuer}/auth",
    "token_endpoint": f"{issuer}/token",
}


class Session(user_check.Session):
    """The service's session, with only the tool that asks the broker for a management link."""

    def rpc(self, method, params):
        if method == "initialize":
            return self.renew()
        token = self.headers["Authorization"].removeprefix("Bearer ")
        client = base64.b64encode(given["resource_client"].encode()).decode()
        _, _, body = user_check.request(
            f"{issuer}/management/ticket",
            urllib.parse.urlencode({"token": token}).encode(),
            {
                "Authorization": f"Basic {client}",
                "Content-Type": "application/x-www-form-urlencoded",
            },
        )
        return {"content": [{"text": body.decode()}]}


visit = SimpleNamespace(
    resource=given["resource"],
    site="us",
    server="us",
    key=given["key"],
    browser=user_check.Browser(),
)
user_check.check_wrong_input(visit)
user_check.check_connecting(visit)
visit.session = Session(visit.resource, visit.refresh_token)
user_check.check_management(visit)
user_check.check_disconnecting(visit)
