#!/usr/bin/env python3
"""Uses the hosted service as a user would, and posts to Slack when the result changes.

Each connection is a JSON file in the state directory, made once by an operator with `connect`,
which signs in through a browser. `run`, from the systemd timer galaxy-mcp-user-check.timer,
goes through every connection: in a history it creates once and then reuses, it uploads a small
local file, runs a tool on it and waits for the result. A failed step is tried again once, five
minutes later, before it is reported.

Usage:
  user-check.py connect NAME URL STATE_DIR   sign in through a browser; URL ends in /mcp
  user-check.py run STATE_DIR                check every connection; Slack on a change

A connection lasts 30 days, as for every user (the service's grant and Galaxy's sign-in both end
then), so `run` warns three days before and reports when it has to be connected again.
"""

import base64
import hashlib
import http.server
import json
import os
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

CLIENT_ID = "galaxy-user-check"
CONNECTION_DAYS = 30
WARN_DAYS = 3
RETRY_SECONDS = 300
WAIT_ROUNDS = 20
HISTORY_NAME = "Scheduled user check"
FILE_BYTES = b"Galaxy hosted service user check\n"


class CheckFailed(Exception):
    pass


def request(url, data=None, headers=None, method=None, timeout=60):
    """The response's status, headers and body; an HTTP error status is returned, not raised."""
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


def get_json(url):
    status, _, body = request(url)
    if status != 200:
        raise CheckFailed(f"{url} answered {status}")
    return json.loads(body)


def endpoints(resource):
    """The service's token and authorization endpoints, from its published metadata."""
    parts = urllib.parse.urlsplit(resource)
    metadata = get_json(
        f"{parts.scheme}://{parts.netloc}/.well-known/oauth-protected-resource{parts.path}"
    )
    issuer = metadata["authorization_servers"][0].rstrip("/")
    return get_json(f"{issuer}/.well-known/oauth-authorization-server")


def token_request(resource, fields):
    status, _, body = request(
        endpoints(resource)["token_endpoint"],
        urllib.parse.urlencode({"client_id": CLIENT_ID, "resource": resource, **fields}).encode(),
        {"Content-Type": "application/x-www-form-urlencoded"},
    )
    if status != 200:
        raise CheckFailed(
            f"the token endpoint answered {status}: {json.loads(body).get('error', '')}"
        )
    return json.loads(body)


def sign_in(path, connection):
    """A new access token. The old refresh token stops working, so the new one is kept at once."""
    tokens = token_request(
        connection["resource"],
        {"grant_type": "refresh_token", "refresh_token": connection["refresh_token"]},
    )
    connection["refresh_token"] = tokens["refresh_token"]
    save(path, connection)
    return tokens


def save(path, connection):
    new = path.with_suffix(".new")
    new.write_text(json.dumps(connection, indent=2) + "\n")
    new.chmod(0o600)
    new.replace(path)


def connect(name, resource, state_dir):
    """Signs in through the browser with the code flow and PKCE, and keeps the refresh token."""
    verifier = secrets.token_urlsafe(48)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    )
    state = secrets.token_urlsafe(16)
    received = {}

    class Callback(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
            if query.get("state") == state:
                received.update(query)
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(
                b"Connected. You can close this tab.\n"
                if "code" in received
                else b"Not connected.\n"
            )

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Callback)
    redirect_uri = f"http://127.0.0.1:{server.server_port}/callback"
    url = (
        endpoints(resource)["authorization_endpoint"]
        + "?"
        + urllib.parse.urlencode(
            {
                "client_id": CLIENT_ID,
                "response_type": "code",
                "redirect_uri": redirect_uri,
                "scope": "galaxy:full offline_access",
                "resource": resource,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "state": state,
                "prompt": "consent",
            }
        )
    )
    print(f"Sign in in the browser. If it does not open, go to:\n{url}")
    webbrowser.open(url)
    while "code" not in received and "error" not in received:
        server.handle_request()
    if "error" in received:
        sys.exit(f"Not connected: {received['error']}")
    tokens = token_request(
        resource,
        {
            "grant_type": "authorization_code",
            "code": received["code"],
            "redirect_uri": redirect_uri,
            "code_verifier": verifier,
        },
    )
    state_dir.mkdir(parents=True, exist_ok=True)
    save(
        state_dir / f"{name}.json",
        {
            "name": name,
            "resource": resource,
            "refresh_token": tokens["refresh_token"],
            "connected_at": int(time.time()),
        },
    )
    print(f"Saved {state_dir / (name + '.json')}.")


class Session:
    """A client of the service's /mcp endpoint, as an AI client is."""

    def __init__(self, path, connection):
        self.path = path
        self.connection = connection
        self.resource = connection["resource"]
        self.renew_at = 0
        self.headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        self.next_id = 0
        self.rpc(
            "initialize",
            {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": CLIENT_ID, "version": "1"},
            },
        )

    def rpc(self, method, params):
        # Waiting for Galaxy's queue can outlast an access token.
        if time.time() > self.renew_at:
            tokens = sign_in(self.path, self.connection)
            self.headers["Authorization"] = f"Bearer {tokens['access_token']}"
            self.renew_at = time.time() + tokens["expires_in"] / 2
        self.next_id += 1
        body = json.dumps(
            {"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params}
        ).encode()
        status, headers, raw = request(self.resource, body, self.headers, timeout=180)
        if status != 200:
            raise CheckFailed(f"{method} answered HTTP {status}")
        if headers.get("Mcp-Session-Id"):
            self.headers["Mcp-Session-Id"] = headers["Mcp-Session-Id"]
        text = raw.decode()
        if headers.get_content_type() == "text/event-stream":
            text = [line[5:] for line in text.splitlines() if line.startswith("data:")][-1]
        message = json.loads(text)
        if "error" in message:
            raise CheckFailed(f"{method}: {message['error'].get('message')}")
        return message["result"]

    def call(self, tool, arguments):
        result = self.rpc("tools/call", {"name": tool, "arguments": arguments})
        content = result.get("structuredContent")
        if content is None:
            text = "".join(item.get("text", "") for item in result.get("content", []))
            try:
                content = json.loads(text)
            except ValueError:
                content = {"message": text}
        if result.get("isError") or content.get("success") is False:
            raise CheckFailed(
                f"{tool}: {content.get('message') or content.get('error') or 'failed'}"
            )
        return content


def wait(session, instance, history, dataset):
    """Until the dataset is ready; Galaxy's queue on a busy day takes minutes."""
    for _ in range(WAIT_ROUNDS):
        data = session.call(
            "wait_for_datasets",
            {
                "instance": instance,
                "historyId": history,
                "datasetIds": [dataset],
                "timeoutSeconds": 45,
            },
        )["data"]
        if data["failed"] or data["missing"]:
            raise CheckFailed(f"dataset {dataset} failed in Galaxy")
        if data["done"]:
            return
    raise CheckFailed(f"dataset {dataset} still processing after {WAIT_ROUNDS * 45 // 60} minutes")


def wait_run(session, instance, run_id):
    """Until the tool run has finished, as get_run_status reports it."""
    for _ in range(WAIT_ROUNDS):
        run = session.call(
            "get_run_status", {"instance": instance, "kind": "tool", "runId": run_id}
        )["run"]
        if run["state"] == "completed":
            return
        if run["jobs"]["failed"] or run["state"] == "failed":
            raise CheckFailed(f"run {run_id} failed: {run.get('message', '')}")
        time.sleep(45)
    raise CheckFailed(f"run {run_id} not finished after {WAIT_ROUNDS * 45 // 60} minutes")


def check(path):
    """Runs a user's steps once. None when they all work, else the step and what failed."""
    connection = json.loads(path.read_text())
    step = "connection"
    try:
        session = Session(path, connection)
        sites = session.call("get_galaxy_connections", {})["connections"]
        if len(sites) != 1:
            raise CheckFailed(f"{len(sites)} Galaxy sites connected; connect exactly one")
        instance = sites[0]["instance"]

        step = "history"
        histories = session.call("get_histories", {"instance": instance, "limit": 20})["histories"]
        history = next((item["id"] for item in histories if item["name"] == HISTORY_NAME), None)
        if history is None:
            history = session.call(
                "create_history",
                {
                    "instance": instance,
                    "historyName": HISTORY_NAME,
                    "purpose": "Scheduled check of the hosted service.",
                },
            )["data"]["id"]

        step = "local file upload"
        target = {"instance": instance, "historyId": history, "fileName": "user-check.txt"}
        upload = session.call("start_file_upload", {**target, "size": len(FILE_BYTES)})["upload"]
        status, _, _ = request(
            upload["url"],
            FILE_BYTES,
            {
                "Tus-Resumable": "1.0.0",
                "Upload-Offset": "0",
                "Content-Type": "application/offset+octet-stream",
            },
            method="PATCH",
        )
        if status != 204:
            raise CheckFailed(f"sending the file answered HTTP {status}")
        dataset = session.call("finish_file_upload", {**target, "sessionId": upload["session_id"]})[
            "data"
        ]["outputs"][0]["id"]
        wait(session, instance, history, dataset)

        step = "tool run"
        run = session.call(
            "run_tool",
            {
                "instance": instance,
                "historyId": history,
                "toolId": "cat1",
                "inputs": {"input1": {"src": "hda", "id": dataset}},
                "purpose": "Scheduled check that a tool runs on an uploaded file.",
            },
        )
        wait_run(session, instance, run["data"]["toolRequestId"])
    except CheckFailed as error:
        return f"{step}: {error}"
    except (OSError, ValueError, KeyError, IndexError, TypeError) as error:
        return f"{step}: {type(error).__name__}: {error}"
    return None


def status(path, now):
    """ok, failed, expiring or expired, with a detail line."""
    connection = json.loads(path.read_text())
    days = (now - connection["connected_at"]) / 86400
    if days >= CONNECTION_DAYS:
        return "expired", "connect it again"
    failure = check(path)
    if failure:
        # One slow answer must not page: check again first.
        time.sleep(RETRY_SECONDS)
        failure = check(path)
    if failure:
        return "failed", failure
    if days >= CONNECTION_DAYS - WARN_DAYS:
        return "expiring", f"expires in {CONNECTION_DAYS - days:.0f} days; connect it again"
    return "ok", "all steps work"


ALERTS = {
    "failed": ("red", "Galaxy user check failed"),
    "expiring": ("amber", "Galaxy user check connection expires soon"),
    "expired": ("amber", "Galaxy user check connection expired"),
    "ok": ("green", "Galaxy user check passed"),
}


def run(state_dir):
    """Checks every connection and posts each one whose status changed since the last post."""
    delivered_path = state_dir / "delivered.json"
    delivered = json.loads(delivered_path.read_text()) if delivered_path.exists() else {}
    notify = Path(__file__).resolve().parent / "notify-slack.py"
    for path in sorted(state_dir.glob("*.json")):
        if path == delivered_path:
            continue
        name = path.stem
        level, detail = status(path, time.time())
        print(f"{name}: {level}: {detail}")
        if level == delivered.get(name, "ok"):
            continue
        color, title = ALERTS[level]
        fields = [
            f"Connection={name}",
            f"Detail={detail}",
            f"Host={os.environ.get('SERVER_NAME', '')}",
        ]
        if subprocess.run([sys.executable, str(notify), color, title, *fields]).returncode == 0:
            delivered[name] = level
            save(delivered_path, delivered)


def main():
    command, *args = sys.argv[1:] or [""]
    if command == "connect" and len(args) == 3:
        connect(args[0], args[1], Path(args[2]))
    elif command == "run" and len(args) == 1:
        run(Path(args[0]))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
