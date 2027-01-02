#!/usr/bin/env python3
"""Uses the hosted service as a user would, and posts to Slack when the result changes.

It runs the checks of docs/manual-test.md that need neither an AI client nor a person. A
connection is a JSON file in the state directory, of one of two kinds:
  key       holds the Galaxy API key of the test account. Every check opens the public pages, tries
            wrong input on the connect page, connects with the key, and disconnects at the end.
  sign-in   holds the refresh token of a sign-in through a browser. It lasts 30 days, as for every
            user (the service's grant and Galaxy's sign-in both end then), so `run` warns three
            days before and reports when it has to be connected again.

`run`, from the systemd timer galaxy-mcp-user-check.timer, goes through every connection. After a
failure everything is tried again once, five minutes later; only what fails then is reported.
Datasets go to one history a month. The service has no tool to delete it: delete old ones in Galaxy.

It runs on another machine than the service, installed by user-check.yml. Should it stop, the
service's own monitor.sh notices that its calls no longer come.

Usage:
  user-check.py connect NAME URL STATE_DIR   sign in with a browser anywhere; URL ends in /mcp
  user-check.py key NAME URL SITE STATE_DIR  save an API key; SITE is the site's name, such as us
  user-check.py run STATE_DIR                check every connection; Slack on a change
  user-check.py once URL SITE                check a server once with an API key; saves nothing

A check with a key sends 21 of the 30 forms a minute the service takes from one address: leave a
minute between two of them.
"""

import base64
import getpass
import hashlib
import html
import html.parser
import http.cookiejar
import json
import math
import re
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from types import SimpleNamespace

CLIENT_ID = "galaxy-user-check"
CLIENT_NAME = "Scheduled user check"
# Nothing listens here: the operator copies the address the browser ends on.
REDIRECT_URI = "http://127.0.0.1/callback"
CONNECTION_DAYS = 30
WARN_DAYS = 3
RETRY_SECONDS = 300
# All of one check's waiting for Galaxy's queue, which on a busy day takes minutes.
QUEUE_SECONDS = 1800
POLL_SECONDS = 15

PURPOSE = "Scheduled check of the hosted service."
WRONG_KEY = "0123456789abcdef0123456789abcdef"
ADAPTER = "AGATCGGAAGAGC"
INSERT = "ACGTACGTTTGACCAGTCAG"
READ = f"{INSERT}{ADAPTER}ACACGTC"
READS = f"@read1\n{READ}\n+\n{'I' * len(READ)}\n"
# A small IWC workflow. Of these rows it keeps the one that varies most.
WORKFLOW = "filter a matrix by highly variable features"
MATRIX = "gene\ts1\ts2\ts3\nsteady\t5\t5\t5\nchanging\t1\t9\t20\nnoisy\t4\t5\t7\n"
MOST_VARIABLE = "gene\ts1\ts2\ts3\nchanging\t1\t9\t20\n"


class CheckFailed(Exception):
    pass


class StillProcessing(CheckFailed):
    """Galaxy's queue is long; nothing is known to be broken."""


def expect(condition, message):
    if not condition:
        raise CheckFailed(message)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(url, data=None, headers=None, method=None, timeout=60, opener=None):
    """The response's status, headers and body; an HTTP error status is returned, not raised."""
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with (opener.open if opener else urllib.request.urlopen)(req, timeout=timeout) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


def origin(url):
    parts = urllib.parse.urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


# Signing in


def get_json(url):
    status, _, body = request(url)
    if status != 200:
        raise CheckFailed(f"{url} answered {status}")
    return json.loads(body)


def resource_metadata_url(resource):
    path = urllib.parse.urlsplit(resource).path
    return f"{origin(resource)}/.well-known/oauth-protected-resource{path}"


def endpoints(resource):
    """The service's token and authorization endpoints, from its published metadata."""
    issuer = get_json(resource_metadata_url(resource))["authorization_servers"][0].rstrip("/")
    return get_json(f"{issuer}/.well-known/oauth-authorization-server")


def token_request(resource, fields):
    status, _, body = request(
        endpoints(resource)["token_endpoint"],
        urllib.parse.urlencode({"client_id": CLIENT_ID, "resource": resource, **fields}).encode(),
        {"Content-Type": "application/x-www-form-urlencoded"},
    )
    if status != 200:
        error = json.loads(body).get("error", "")
        if error == "invalid_grant":
            raise CheckFailed("the connection has ended; connect it again")
        raise CheckFailed(f"the token endpoint answered {status}: {error}")
    return json.loads(body)


def authorization(resource):
    """The address that starts the code flow with PKCE, its state and its verifier."""
    verifier = secrets.token_urlsafe(48)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    )
    state = secrets.token_urlsafe(16)
    query = urllib.parse.urlencode(
        {
            "client_id": CLIENT_ID,
            "response_type": "code",
            "redirect_uri": REDIRECT_URI,
            "scope": "galaxy:full offline_access",
            "resource": resource,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "state": state,
            "prompt": "consent",
        }
    )
    return f"{endpoints(resource)['authorization_endpoint']}?{query}", state, verifier


def callback(address, state):
    """The parameters the browser came back with, when they answer this sign-in."""
    answer = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(address).query))
    return answer if answer.get("state") == state else {"error": "not the address of this sign-in"}


def tokens_for(resource, code, verifier):
    return token_request(
        resource,
        {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": REDIRECT_URI,
            "code_verifier": verifier,
        },
    )


def save(path, connection):
    new = path.with_suffix(".new")
    new.touch(mode=0o600)
    new.write_text(json.dumps(connection, indent=2) + "\n")
    new.replace(path)


def connect(name, resource, state_dir):
    """Signs in with the code flow and PKCE, and keeps the refresh token."""
    address, state, verifier = authorization(resource)
    print(f"Open this address in a browser and connect:\n{address}")
    print(
        "The browser ends on a 127.0.0.1 page that does not load. Paste its address here at once:"
    )
    answer = callback(input().strip(), state)
    if "code" not in answer:
        sys.exit(f"Not connected: {answer.get('error')}")
    path = state_dir / f"{name}.json"
    save(
        path,
        {
            "resource": resource,
            "refresh_token": tokens_for(resource, answer["code"], verifier)["refresh_token"],
            "connected_at": int(time.time()),
        },
    )
    print(f"Saved {path}.")


def ask_key(site):
    return getpass.getpass(f"The test account's API key on {site}: ").strip()


# The service's web pages, as a browser uses them


class Forms(html.parser.HTMLParser):
    """The forms of a page: where each posts, its fields as first shown, and its buttons' text."""

    def __init__(self, text):
        super().__init__()
        self.forms = []
        self.in_button = False
        self.feed(text)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "form":
            self.forms.append(
                SimpleNamespace(action=attrs["action"], fields={}, choices=set(), text="")
            )
        elif tag == "button":
            self.in_button = True
        elif tag == "input" and self.forms:
            form = self.forms[-1]
            if attrs["type"] in ("checkbox", "radio"):
                form.choices.add(attrs["name"])
            else:
                form.fields[attrs["name"]] = attrs.get("value", "")

    def handle_endtag(self, tag):
        if tag == "button":
            self.in_button = False

    def handle_data(self, data):
        if self.in_button:
            self.forms[-1].text += data


class Page:
    def __init__(self, url, status, text):
        self.url = url
        self.status = status
        self.html = text
        shown = re.sub(r"<[^>]+>", "", re.sub(r"<style.*?</style>", "", text, flags=re.S))
        self.text = " ".join(html.unescape(shown).split())

    def expect(self, what, status, *texts):
        missing = [text for text in texts if text not in self.text]
        if self.status != status or missing:
            title = re.search(r"<h1>(.*?)</h1>", self.html)
            shown = f' "{html.unescape(title[1])}"' if title else ""
            lacks = f" without {missing}" if missing else ""
            raise CheckFailed(f"{what} answered {self.status}{shown}{lacks}")
        return self

    def form(self, button):
        """The first form with this button."""
        found = next((form for form in Forms(self.html).forms if button in form.text), None)
        expect(found, f'no "{button}" on the page')
        return found


class Browser:
    """Keeps cookies, and stays on the site it opens until that sends it back to the app."""

    def __init__(self):
        self.opener = urllib.request.build_opener(
            NoRedirect, urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )

    def open(self, url, fields=None):
        """The page, or the app's address it leads to."""
        home, data, headers = origin(url), None, {}
        if fields is not None:
            data = urllib.parse.urlencode(fields).encode()
            headers = {
                "Content-Type": "application/x-www-form-urlencoded",
                "Origin": home,
            }
        for _ in range(10):
            if url.startswith(REDIRECT_URI):
                return url
            expect(origin(url) == home, f"the page leads to {origin(url)}")
            status, reply, body = request(url, data, headers, opener=self.opener)
            if status not in (302, 303):
                return Page(url, status, body.decode())
            url, data, headers = urllib.parse.urljoin(url, reply["Location"]), None, {}
        raise CheckFailed("the page redirects without end")

    def submit(self, page, button, **fields):
        form = page.form(button)
        target = urllib.parse.urljoin(page.url, form.action)
        expect(origin(target) == origin(page.url), f"the form posts to {origin(target)}")
        return self.open(target, {**form.fields, **fields})

    def follow(self, page):
        """Where a page that moves on by itself leads."""
        target = re.search(r'http-equiv="refresh" content="0;url=([^"]+)"', page.html)
        expect(target, "the page does not return to the app")
        return self.open(urllib.parse.urljoin(page.url, html.unescape(target[1])))


def choose(form, site, key):
    """The fields that choose one site and its API key in a site form."""
    fields = {f"site.{site}": "yes", f"api_key.{site}": key}
    expect(f"api_key.{site}" in form.fields, f"the page does not offer the site {site}")
    if f"method.{site}" in form.choices:
        fields[f"method.{site}"] = "key"
    return fields


# The service's tools


class Session:
    """A client of the service's /mcp endpoint, as an AI client is."""

    def __init__(self, resource, refresh_token, keep=lambda token: None):
        """`keep` gets each new refresh token: the one before it no longer works."""
        self.resource = resource
        self.refresh_token = refresh_token
        self.keep = keep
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

    def renew(self):
        tokens = token_request(
            self.resource, {"grant_type": "refresh_token", "refresh_token": self.refresh_token}
        )
        expect(tokens["refresh_token"] != self.refresh_token, "the refresh token did not change")
        self.refresh_token = tokens["refresh_token"]
        self.keep(self.refresh_token)
        self.headers["Authorization"] = f"Bearer {tokens['access_token']}"
        self.renew_at = time.time() + tokens["expires_in"] / 2

    def rpc(self, method, params):
        # Waiting for Galaxy's queue can outlast an access token.
        if time.time() > self.renew_at:
            self.renew()
        self.next_id += 1
        body = json.dumps(
            {"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params}
        ).encode()
        status, headers, raw = request(self.resource, body, self.headers, timeout=180)
        if status != 200:
            raise CheckFailed(f"{method} answered HTTP {status}")
        text = raw.decode()
        if headers.get_content_type() == "text/event-stream":
            text = [line[5:] for line in text.splitlines() if line.startswith("data:")][-1]
        message = json.loads(text)
        if "error" in message:
            raise CheckFailed(f"{method}: {message['error'].get('message')}")
        return message["result"]

    def call(self, tool, **arguments):
        result = self.rpc("tools/call", {"name": tool, "arguments": arguments})
        text = "".join(item.get("text", "") for item in result["content"])
        if result.get("isError"):
            raise CheckFailed(f"{tool}: {text or 'failed'}")
        content = json.loads(text)
        if "server" in arguments:
            expect(content.get("server") == arguments["server"], f"{tool} does not name its site")
        return content.get("data", content)


def wait(visit, *datasets):
    """Until the datasets are ready."""
    while True:
        data = visit.session.call(
            "wait_for_datasets",
            server=visit.server,
            history_id=visit.history,
            dataset_ids=list(datasets),
            timeout_seconds=45,
        )
        if data["done"]:
            states = [item["state"] for item in data["datasets"]]
            expect(states == ["ok"] * len(datasets), f"Galaxy left the datasets {states}")
            return
        still_time(visit, f"{len(datasets)} dataset(s)")


def still_time(visit, what):
    if time.time() > visit.deadline:
        raise StillProcessing(f"{what} still processing after {QUEUE_SECONDS // 60} minutes")


def content(visit, dataset):
    """The dataset's text and details."""
    data = visit.session.call(
        "get_dataset_details", server=visit.server, dataset_id=dataset, preview_lines=50
    )
    return data.get("preview", {}).get("lines"), data["dataset"]


def run_tool(visit, tool, inputs):
    """The id of the run's first output."""
    started = visit.session.call(
        "run_tool",
        server=visit.server,
        history_id=visit.history,
        tool_id=tool,
        inputs=inputs,
        purpose=PURPOSE,
    )
    if started.get("incomplete"):
        raise StillProcessing(
            f"Galaxy accepted {tool} but had not started it when run_tool answered"
        )
    return started["outputs"][0]["id"]


# The checks, in the order of docs/manual-test.md. Each one gets the visit: what is connected and
# what the checks before it made.


def check_pages(visit):
    home = origin(visit.resource)
    images = {"/favicon.png"}
    for path, texts in (
        ("/", ("Then sign in with", "or paste your API key")),
        ("/support", ("Support",)),
        ("/privacy", ("Privacy",)),
        ("/terms", ("Terms",)),
    ):
        page = visit.browser.open(home + path)
        page.expect(path, 200, *texts)
        images.update(re.findall(r'<img[^>]* src="([^"]+)"', page.html))
    for image in sorted(images):
        status, headers, _ = request(urllib.parse.urljoin(home, image))
        expect(
            status == 200 and headers.get_content_maintype() == "image",
            f"{image} answered {status}",
        )


def check_wrong_input(visit):
    browser = visit.browser
    address, state, _ = authorization(visit.resource)
    page = browser.open(address).expect("the connect page", 200, f"{CLIENT_NAME} wants to read")
    form = page.form("Connect Galaxy")
    for what, fields, message in (
        ("no site", {}, "Tick at least one Galaxy site"),
        ("a site without a key", choose(form, visit.site, ""), "Paste your API key for"),
        ("a key with a space", choose(form, visit.site, "a b"), "contains a space"),
        (
            "a key with an invisible character",
            choose(form, visit.site, "a\u200bb"),
            "contains a space",
        ),
        ("a wrong key", choose(form, visit.site, WRONG_KEY), "did not accept this API key"),
    ):
        refusal = browser.submit(page, "Connect Galaxy", consent="yes", action="connect", **fields)
        refusal.expect(what, 400, message, "Back to Connect Galaxy")
        page = browser.open(page.url).expect("the connect page after a mistake", 200)
    cancelled = browser.submit(page, "Cancel", action="cancel")
    cancelled.expect("Cancel", 200, "Connection cancelled. Returning to your AI app…")
    error = callback(browser.follow(cancelled), state).get("error")
    expect(error == "access_denied", f"the app hears {error} after Cancel")


def check_connecting(visit):
    address, state, verifier = authorization(visit.resource)
    page = visit.browser.open(address).expect("the connect page", 200)
    fields = choose(page.form("Connect Galaxy"), visit.site, visit.key)
    done = visit.browser.submit(page, "Connect Galaxy", consent="yes", action="connect", **fields)
    done.expect("the API key", 200, "Finishing your Galaxy connection")
    answer = callback(visit.browser.follow(done), state)
    expect("code" in answer, f"the app hears {answer.get('error')} after connecting")
    visit.refresh_token = tokens_for(visit.resource, answer["code"], verifier)["refresh_token"]


def check_session(visit):
    visit.session = Session(visit.resource, visit.refresh_token, visit.keep)
    sites = visit.session.call("get_galaxy_connections")["connections"]
    expect(len(sites) == 1, f"{len(sites)} Galaxy sites; connect it again with exactly one")
    expect(sites[0]["connected"], f"{sites[0]['server']} is not connected")
    visit.server = sites[0]["server"]


def check_history(visit):
    call, server = visit.session.call, visit.server
    expect(call("get_user", server=server).get("id"), "get_user names no user")
    name = time.strftime(f"{CLIENT_NAME} %Y-%m", time.gmtime())
    found = call("get_histories", server=server, name=name, limit=1)
    if found:
        visit.history = found[0]["id"]
        return
    made = call("create_history", server=server, history_name=name, purpose=PURPOSE)
    visit.history = made["id"]
    details = call("get_history_details", server=server, history_id=made["id"])["history"]
    expect(PURPOSE in (details["annotation"] or ""), "the history does not carry its purpose")


def check_card(visit):
    tools = {tool["name"]: tool for tool in visit.session.rpc("tools/list", {})["tools"]}
    card = tools["show_history"]["_meta"]["ui"]["resourceUri"]
    page = visit.session.rpc("resources/read", {"uri": card})["contents"][0]["text"]
    expect("<script" in page, "the history card has no script")
    visit.session.call("show_history", server=visit.server, history_id=visit.history)


def management_page(visit, browser):
    """Opens a new management link; gives the link and the page behind it."""
    link = visit.session.call("get_connection_management_link")["url"]
    opened = browser.open(link).expect("the management link", 200)
    page = browser.submit(opened, "Continue").expect("the management page", 200, CLIENT_NAME)
    return link, page


def check_management(visit):
    browser = visit.browser
    link, page = management_page(visit, browser)
    for button in ("Change", "Add a Galaxy site", "Remove site", "Disconnect this client"):
        page.form(button)
    browser.submit(page, "Add a Galaxy site").expect(
        "Add a Galaxy site", 200, "Tick the sites to add"
    )
    change = browser.submit(page, "Change").expect("Change", 200, "use another account's key")
    fields = choose(change.form("Save"), visit.server, WRONG_KEY)
    refusal = browser.submit(change, "Save", consent="yes", **fields)
    refusal.expect("a wrong key", 400, "API key not accepted")
    browser.submit(refusal, "Back to the form").expect(
        "Back to the form", 200, "use another account's key"
    )
    browser.open(link).expect("a used management link", 400, "This link no longer works")


def check_file_upload(visit):
    target = {"server": visit.server}
    for name, text in (("matrix.tabular", MATRIX), ("reads.fastqsanger", READS)):
        body = text.encode()
        upload = visit.session.call("start_file_upload", **target, file_name=name, size=len(body))
        status, _, _ = request(
            upload["upload_url"],
            body,
            {
                "Tus-Resumable": "1.0.0",
                "Upload-Offset": "0",
                "Content-Type": "application/offset+octet-stream",
            },
            method="PATCH",
        )
        expect(status == 204, f"sending the file answered HTTP {status}")
        visit.files[name] = visit.session.call(
            "finish_file_upload",
            **target,
            file_name=name,
            history_id=visit.history,
            session_id=upload["session_id"],
        )["outputs"][0]["id"]
    wait(visit, *visit.files.values())
    for name, text in (("matrix.tabular", MATRIX), ("reads.fastqsanger", READS)):
        expect(content(visit, visit.files[name])[0] == text, f"{name} reads differently in Galaxy")


def check_url_upload(visit):
    # A file of the service's own, so that no other site has to be up.
    url = resource_metadata_url(visit.resource)
    history = {"server": visit.server, "history_id": visit.history}
    upload = visit.session.call(
        "upload_file_from_url", **history, url=url, file_name="from-url.json"
    )
    dataset = upload["outputs"][0]["id"]
    now = visit.session.call("wait_for_datasets", **history, timeout_seconds=1)
    if dataset not in [item["id"] for item in now["datasets"]]:
        state = content(visit, dataset)[1]["state"]
        expect(state == "ok", f"wait_for_datasets without ids leaves out the upload, still {state}")
    wait(visit, dataset)
    after = visit.session.call("wait_for_datasets", **history, timeout_seconds=1)["datasets"]
    expect(
        dataset not in [item["id"] for item in after],
        "wait_for_datasets without ids still lists the finished upload",
    )
    text, _ = content(visit, dataset)
    expect(json.loads(text) == get_json(url), "the file reads differently in Galaxy")


def check_tool_run(visit):
    data = {"src": "hda", "id": visit.files["matrix.tabular"]}
    try:
        run_tool(visit, "cat1", {"input1": data, "no_such_input": "1"})
    except CheckFailed as error:
        expect(
            "no_such_input" in str(error), f"an unknown input is refused without its name: {error}"
        )
    else:
        # The service runs tools on usegalaxy.eu through a Galaxy endpoint that lets them pass.
        expect(visit.server == "eu", "an unknown input is not refused")
    output = run_tool(visit, "cat1", {"input1": data, "queries_0|input2": data})
    wait(visit, output)
    result, details = content(visit, output)
    expect(result == MATRIX * 2, "cat1 gives another result")
    expect(PURPOSE in (details["annotation"] or ""), "the output does not carry its purpose")


def find_tool(visit, name, repository):
    """The installed tool's id and its input template."""
    found = visit.session.call("search_tools_by_name", server=visit.server, query=name)
    tool = next((tool["id"] for tool in found if f"/repos/{repository}/" in tool["id"]), None)
    expect(tool, f"searching for {name} does not find it")
    return tool, visit.session.call("get_tool_input_template", server=visit.server, tool_id=tool)[
        "inputs_template"
    ]


def check_tool_templates(visit):
    _, inputs = find_tool(visit, "DESeq2", "iuc/deseq2")
    selected = inputs["output_options|output_selector"]
    expect(isinstance(selected, list), f"DESeq2's template selects {selected}, not a list")
    tool, inputs = find_tool(visit, "cutadapt", "lparsons/cutadapt")
    expect(
        not [name for name in inputs if "adapters_0" in name], "Cutadapt's template has an adapter"
    )
    inputs["library|input_1"]["id"] = visit.files["reads.fastqsanger"]
    adapter = "library|r1|adapters_0|adapter_source"
    trimming = {f"{adapter}|adapter_source_list": "user", f"{adapter}|adapter": ADAPTER}
    outputs = [run_tool(visit, tool, given) for given in (inputs, {**inputs, **trimming})]
    wait(visit, *outputs)
    results = [content(visit, output)[0].split("\n")[1] for output in outputs]
    expect(results == [READ, INSERT], f"Cutadapt without and with an adapter gives {results}")


def check_workflow(visit):
    call, server = visit.session.call, visit.server
    found = call("search_iwc_workflows", query=WORKFLOW)
    source = next((item["trsID"] for item in found if item["name"] == WORKFLOW), None)
    expect(source, "the IWC catalog does not list the workflow")
    # Imported once: each import adds a copy to the account.
    stored = call("list_workflows", server=server, name=WORKFLOW)
    workflow = (
        stored[0] if stored else call("import_workflow_from_iwc", server=server, trs_id=source)
    )
    template = call("get_workflow_input_template", server=server, workflow_id=workflow["id"])
    steps = {slot["label"]: str(slot["step_index"]) for slot in template["slots"]}
    run = call(
        "invoke_workflow",
        server=server,
        workflow_id=workflow["id"],
        history_id=visit.history,
        inputs={
            steps["input table"]: {"src": "hda", "id": visit.files["matrix.tabular"]},
            steps["number of features to keep"]: 1,
        },
        inputs_by=template["inputs_by"],
    )["id"]
    while True:
        invocation = call("get_invocations", server=server, invocation_id=run)
        outcome = invocation.get("outcome")
        if outcome == "completed":
            break
        expect(outcome not in ("failing", "failed", "cancelled"), f"the run is {outcome}")
        still_time(visit, "the workflow")
        time.sleep(POLL_SECONDS)
    (output,) = invocation["outputs"].values()
    expect(content(visit, output["id"])[0] == MOST_VARIABLE, "the workflow gives another result")


def check_disconnecting(visit):
    _, page = management_page(visit, visit.browser)
    visit.browser.submit(page, "Disconnect this client").expect(
        "Disconnect", 200, "Connection revoked.", "No active connection"
    )
    try:
        visit.session.renew()
    except CheckFailed as error:
        expect("has ended" in str(error), str(error))
    else:
        raise CheckFailed("the connection still works after Disconnect")


# Each check with the ones it needs: when one of those failed, it is left out, not reported too.
CONNECT_CHECKS = (
    ("pages", (), check_pages),
    ("wrong input", (), check_wrong_input),
    ("connecting", (), check_connecting),
)
CHECKS = (
    ("connection", ("connecting",), check_session),
    ("history", ("connection",), check_history),
    ("card", ("history",), check_card),
    ("management page", ("connection",), check_management),
    ("local file upload", ("history",), check_file_upload),
    ("URL upload", ("history",), check_url_upload),
    ("tool run", ("local file upload",), check_tool_run),
    ("tool search and templates", ("local file upload",), check_tool_templates),
    ("workflow run", ("local file upload",), check_workflow),
)
DISCONNECT_CHECKS = (("disconnecting", ("connection",), check_disconnecting),)


def check(connection, keep=lambda token: None):
    """Goes through a user's steps once. The checks that failed, each with its error."""
    resource = connection["resource"]
    visit = SimpleNamespace(
        resource=resource,
        browser=Browser(),
        keep=keep,
        files={},
        deadline=time.time() + QUEUE_SECONDS,
    )
    if "key" in connection:
        visit.site, visit.key = connection["site"], connection["key"]
        checks, passed = CONNECT_CHECKS + CHECKS + DISCONNECT_CHECKS, set()
    else:
        visit.refresh_token = connection["refresh_token"]
        checks, passed = CHECKS, {"connecting"}
    failures = {}
    for name, needs, step in checks:
        if not passed.issuperset(needs):
            print(f"  {name}: left out", flush=True)
            continue
        started = time.time()
        try:
            step(visit)
        except CheckFailed as error:
            failures[name] = error
        except Exception as error:
            # Such as a reply cut off midway, or without a field. The other checks still run.
            failures[name] = CheckFailed(f"{type(error).__name__}: {error}")
        else:
            passed.add(name)
        print(f"  {name}: {failures.get(name, 'ok')} ({time.time() - started:.0f} s)", flush=True)
    return failures


def only_slow(failures):
    return all(isinstance(error, StillProcessing) for error in failures.values())


def status(path, now):
    """The level (a key of ALERTS), a detail line and the checks that failed."""
    connection = json.loads(path.read_text())
    days = (now - connection["connected_at"]) / 86400 if "connected_at" in connection else 0
    if days >= CONNECTION_DAYS:
        return "expired", "connect it again", []

    def keep(refresh_token):
        connection["refresh_token"] = refresh_token
        save(path, connection)

    failures = check(connection, keep)
    if failures and not only_slow(failures):
        # One lost answer must not page: check again first.
        time.sleep(RETRY_SECONDS)
        failures = check(connection, keep)
    if failures:
        detail = "\n".join(f"{name}: {str(error)[:300]}" for name, error in failures.items())
        return "slow" if only_slow(failures) else "failed", detail, sorted(failures)
    if days >= CONNECTION_DAYS - WARN_DAYS:
        left = math.ceil(CONNECTION_DAYS - days)
        return "expiring", f"expires within {left} days; connect it again", []
    return "ok", "all checks pass", []


ALERTS = {
    "failed": ("red", "Galaxy user check failed"),
    "slow": ("amber", "Galaxy user check waited too long for Galaxy's queue"),
    "expiring": ("amber", "Galaxy user check connection expires soon"),
    "expired": ("amber", "Galaxy user check connection expired"),
    "ok": ("green", "Galaxy user check passed"),
}


def post(color, title, *fields):
    """Whether Slack accepted the message."""
    notify = Path(__file__).resolve().parent / "notify-slack.py"
    return subprocess.run([sys.executable, str(notify), color, title, *fields]).returncode == 0


def run(state_dir):
    """Checks every connection and posts each one whose level changed or with a new failure.

    Exits with an error when Slack refused a post. The next run then checks nothing until Slack
    takes posts again: with no calls coming, the service's monitor alerts through its own webhook.
    """
    delivered_path = state_dir / "delivered.json"
    delivered = json.loads(delivered_path.read_text()) if delivered_path.exists() else {}
    unposted = state_dir / "unposted"
    if unposted.exists():
        if not post(
            "amber", "Galaxy user check can post again", "Detail=its last post was refused"
        ):
            sys.exit("Slack still refuses posts; nothing checked.")
        unposted.unlink()
    for path in sorted(state_dir.glob("*.json")):
        if path == delivered_path:
            continue
        name = path.stem
        print(f"{name}:")
        level, detail, failed = status(path, time.time())
        print(f"{name}: {level}: {detail}")
        last = delivered.get(name, {"level": "ok", "failed": []})
        if level == last["level"] and set(failed) <= set(last["failed"]):
            # What works again is forgotten, so that it is posted when it breaks again.
            delivered[name] = {"level": level, "failed": failed}
            save(delivered_path, delivered)
            continue
        color, title = ALERTS[level]
        fields = [
            f"Connection={name}",
            f"Detail={detail}",
            f"Service={json.loads(path.read_text())['resource']}",
        ]
        if post(color, title, *fields):
            delivered[name] = {"level": level, "failed": failed}
            save(delivered_path, delivered)
        else:
            unposted.touch()
    if unposted.exists():
        sys.exit("Slack refused a post.")


def main():
    command, *args = sys.argv[1:] or [""]
    if command == "connect" and len(args) == 3:
        connect(args[0], args[1], Path(args[2]))
    elif command == "key" and len(args) == 4:
        name, resource, site, state_dir = args
        path = Path(state_dir) / f"{name}.json"
        save(path, {"resource": resource, "site": site, "key": ask_key(site)})
        print(f"Saved {path}.")
    elif command == "run" and len(args) == 1:
        run(Path(args[0]))
    elif command == "once" and len(args) == 2:
        resource, site = args
        if check({"resource": resource, "site": site, "key": ask_key(site)}):
            sys.exit("Not all checks pass.")
        print("All checks pass.")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
