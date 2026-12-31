#!/usr/bin/env python3
"""Build once, then run hosted and system tests against an isolated ticket fixture."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import functools
import hashlib
from html import escape
import json
import os
import platform
from pathlib import Path
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import secrets
import subprocess
import sys
import tempfile
from threading import Event, Lock, Thread
from time import monotonic
from urllib.parse import parse_qs, urlencode, urlsplit

from ci_simulator import prepare
from test_plan import inventory, root
from test_results import report, xcode_rows

ios = root / "ios"
fixture = root / "test/browser"

class SignInFixture(SimpleHTTPRequestHandler):
    """A test identity that returns through the same browser callback and cookie boundary as Forge."""
    cookie = "factory_session=" + secrets.token_urlsafe()
    grants = {}
    pairing_code = None
    # The app also retries by itself, so a failure lasts until the test moves on and never only for the first load.
    mode = "fail"
    lock = Lock()
    offline = Event()
    held = Event()
    retried = Event()
    auth_requested = Event()
    login_redirected = Event()
    installed = False
    native = False
    native_read = False
    disconnected = False
    waiting = 1
    first_snapshot = False
    next_poll = Event()
    session_verified = Event()
    native_exchange = False
    authenticated_page = Event()
    release = Event()

    def reply(self, status, body=b"", **headers):
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def session_cookie(self):
        return self.cookie + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000"

    def do_GET(self):
        url = urlsplit(self.path)
        with SignInFixture.lock:
            offline = SignInFixture.offline
            mode, held, release = SignInFixture.mode, SignInFixture.held, SignInFixture.release
            retried, auth_requested, redirected = self.retried, self.auth_requested, self.login_redirected
            cookie, verified, authenticated_page = self.cookie, self.session_verified, self.authenticated_page
            installed = self.installed
        if mode == "gateway" and url.path == "/api/auth":
            auth_requested.set()
            return self.reply(404)  # Public DNS answered first. The gateway has no session to report.
        if url.path in ("/runs/link-first", "/runs/link-held") and mode != "serve":
            if mode == "fail":
                self.reply(404)  # The public gateway serves only Apple's association file.
                offline.set()
                return
            # Opening a link can foreground the app and retry the old page. That request
            # must neither dismiss the offline screen nor signal arrival of the new link.
            if url.path == "/runs/link-held":
                held.set()
            release.wait(60)
            return
        if mode == "pairing" and url.path in ("/api/events", "/api/state") and self.headers.get("X-Forge-Native") == "liveState":
            if cookie not in self.headers.get("Cookie", "").split("; "):
                return self.reply(401)
            if self.disconnected:
                return self.reply(503)
            if url.path == "/api/events":
                return self.reply(404)
            if self.native:
                if self.first_snapshot:
                    self.next_poll.set()
                SignInFixture.first_snapshot = True
            jobs = [{"id": str(i), "state": "waiting"} for i in range(self.waiting)] if self.native else []
            return self.reply(200, json.dumps({"status": {"jobs": jobs}}).encode(), **{"Content-Type": "application/json"})
        if mode == "pairing" and url.path == "/api/state":
            return self.reply(401, b'{"message":"Pair this device"}', **{"Content-Type": "application/json"})
        if mode == "pairing" and url.path in ("/runs/paired", "/runs", "/runs/run-1", "/start", "/queue", "/settings/models"):
            if cookie not in self.headers.get("Cookie", "").split("; "):
                return self.reply(401)
            verified.set()
            if url.path == "/settings/models":
                return self.reply(200, b"<title>Models</title>", **{"Content-Type": "text/html"})
            # The browser suite owns rendering the Runs list. Give the real bridge its
            # measured slots and production CSS without mounting every dashboard page.
            content = b""
            if url.path == "/queue":
                content = b"""<meta name="viewport" content="width=device-width,initial-scale=1">
                    <main id="root"><dialog open class="ticket-panel">Ticket</dialog></main>"""
            if url.path == "/runs/run-1":
                content = b"""<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
                    <link rel="stylesheet" href="/style.css">
                    <main id="root"><div class="runs-split has-run">
                      <div class="runs-list">Runs</div><div class="panel-grip"></div>
                      <div class="runs-detail" data-run="run-1">Full run</div>
                    </div></main>"""
            return self.reply(200, content + b"""<script type="module">
                import {authenticated} from "/lib/store.js";
                import "/lib/router.js";
                import "/lib/theme.js";
                authenticated.value = true;
                await fetch("/__paired-ready", {method: "POST"});
                </script>""", **{"Content-Type": "text/html"})
        if url.path.startswith("/runs/link-"):
            # A unique page and query show which URL the scene actually loaded.
            body = f"<p>{escape(self.path)}</p>".encode()
            replacement = url.path == "/runs/link-held" and mode == "serve"
            if replacement:
                # Publish the rendered text through WKWebView.title during the load.
                body += b"<script>document.title = document.body.innerText</script>"
            self.reply(200, body, **{"Content-Type": "text/html"})
            if replacement:
                # Keep the old load hung through the retry, never through teardown.
                release.set()
                retried.set()
            return
        if url.path == "/" and mode != "serve":
            self.reply(503)
            # The host app can load / as well. Only the installed session owns this outage.
            if mode == "pairing" and cookie in self.headers.get("Cookie", "").split("; "):
                offline.set()
            return
        if url.path == "/api/auth":
            status = {"mode": "oidc", "nativeHandoff": True}
            if mode == "pairing":
                status = {"mode": "pairing", "nativeHandoff": False,
                          "starts": [{"route": "/start", "text": "Start a run"}],
                          "ticket": {"route": "/ticket", "text": "Ticket"},
                          "detail": {"route": "/runs/:id", "text": "Run"},
                          "screen": {"route": "/run-summary", "text": "Run summary", "symbol": "chart.bar"}}
            if mode in ("serve", "pairing") and self.headers.get("X-Forge-Native") == "session":
                if self.native and self.headers.get("X-Forge-Dashboard") == "1":
                    status["tabs"] = [{"route": route, "text": text} for route, text in [
                        ("/", "Now"), ("/queue", "Queue"), ("/runs", "Runs"), ("/sources", "Sources"), ("/controls", "Controls")]]
                    status["dashboard"] = [{"route": "/screens/recent", "text": "Recent"}]
                    status["dashboard"].extend([status["tabs"][0], status["tabs"][4]])
                    status["queue"] = status["tabs"][1]
                    status["settings"] = {"route": "/settings", "text": "Settings"}
                    status["list"] = status["tabs"][2]
                    status["accents"] = {"ocean": {"light": "#123456", "dark": "#abcdef"}}
                status["signedIn"] = cookie in self.headers.get("Cookie", "").split("; ")
            self.reply(200, json.dumps(status).encode(), **{"Content-Type": "application/json"})
            # A late probe from the app host cannot acknowledge the installed session.
            if not installed or status.get("signedIn"):
                auth_requested.set()
            else:
                print("Auth probe without the installed session", flush=True)
            return
        if url.path == "/auth/login":
            query = parse_qs(url.query, keep_blank_values=True)
            challenges = query.get("native_challenge", [])
            if len(challenges) != 1 or not challenges[0] or query.get("returnTo") != ["/"]:
                print(f"Expected one app challenge and the original returnTo, got {len(challenges)} challenges", flush=True)
                return self.reply(400)
            challenge = challenges[0]
            code = secrets.token_urlsafe(32)
            self.grants[code] = challenge
            callback = "house.thezoo.t3factory://sign-in?" + urlencode({"state": challenge, "code": code})
            self.reply(302, Location=callback)
            redirected.set()
            return
        if url.path == "/" and cookie not in self.headers.get("Cookie", "").split("; "):
            # Follow Forge's automatic login navigation with stale page-supplied challenges.
            return self.reply(200, b"""<meta name="viewport" content="width=device-width"><script>
                              location.assign('/auth/login?native_challenge=old&returnTo=%2F&native_challenge=stale')
                              </script>""",
                              **{"Content-Type": "text/html"})
        super().do_GET()
        if url.path == "/":
            authenticated_page.set()

    @classmethod
    def reset(cls):
        """Start the next test from a fresh fixture: failing, with nothing held or signed in."""
        with cls.lock:
            cls.release.set()
            cls.release = Event()
            cls.offline = Event()
            cls.held = Event()
            cls.retried = Event()
            cls.auth_requested = Event()
            cls.login_redirected = Event()
            cls.installed = False
            cls.native = False
            cls.native_read = False
            cls.disconnected = False
            cls.waiting = 1
            cls.first_snapshot = False
            cls.next_poll = Event()
            cls.session_verified = Event()
            cls.native_exchange = False
            cls.authenticated_page = Event()
            cls.mode = "fail"
            cls.grants.clear()
            cls.pairing_code = None
            cls.cookie = "factory_session=" + secrets.token_urlsafe()

    def do_DELETE(self):
        if (self.path != "/api/session" or self.mode != "pairing"
                or self.headers.get("Origin") != "http://" + self.headers["Host"]
                or self.cookie not in self.headers.get("Cookie", "").split("; ")):
            return self.reply(403)
        self.reply(200, b'{"ok":true}', **{"Content-Type": "application/json",
                   "Set-Cookie": "factory_session=; HttpOnly; Path=/; Max-Age=0"})

    def do_POST(self):
        if self.path in ("/__disconnect", "/__reconnect"):
            SignInFixture.disconnected = self.path == "/__disconnect"
            return self.reply(204)
        if self.path == "/api/config" and self.native:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            edits = body["native"]["input"]["edits"]
            return self.reply(200 if edits == [{"values": {"file": "review.md"}}] else 400, b'{}')
        if self.path == "/api/native/screen" and self.mode == "pairing":
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if (self.cookie not in self.headers.get("Cookie", "").split("; ")
                    or self.headers.get("Origin") != "http://" + self.headers["Host"]):
                return self.reply(403)
            if self.disconnected:
                return self.reply(503)
            if self.native and body.get("route") in ("/", "/queue"):
                now = body["route"] == "/"
                def group(key, title, rows):
                    return {"id": key, "heading": {"text": title + " · " + str(len(rows)), "menu": [
                        {"intent": "collapse", "text": "Collapse", "symbol": "chevron.up"}]}, "rows": rows or [
                        {"id": key + "-empty", "kind": "notice", "text": "Nothing needs you."}]}

                def run(index, title):
                    return {"id": "run-" + str(index), "text": "APP-" + str(index),
                            "detail": title + " · Claude is executing", "status": {"text": "Running", "tone": "on"},
                            "link": {"route": "/runs/:id", "presentation": "native", "input": {"id": "run-" + str(index)}},
                            "menu": [{"intent": "open", "text": "Open run"}]}

                page = {"presentation": "native", "version": 1, "route": body["route"], "requires": ["screen.v1"],
                        "layout": "list", "state": "ready", "revision": "first", "panel": {
                            "text": "Now" if now else "Queue", "buttons": [
                                {"intent": "refresh", "text": "Refresh", "symbol": "arrow.clockwise"}]},
                        "head": {"id": "summary", "text": "6 running · 0 need you · 1 queued" if now else "Queue on",
                                 "detail": "Nothing eligible to start." if now else "1 queued · 228 ready · 65 held"}}
                if now:
                    page["panel"]["buttons"].insert(0, {"intent": "navigate", "text": "Start a run",
                        "symbol": "plus", "values": {"route": "/start/new"}})
                    page["sections"] = [group("needs", "Needs you", []), group("working", "Working", [
                        run(1, "Isolate reader rendering from untrusted page scripts")]), group("ci", "CI and review", [
                        run(i, title) for i, title in enumerate(["Check the build", "Keep the release notes in sync",
                            "Restore search filters", "Review image loading", "Improve offline support"], 2)])]
                else:
                    page["panel"]["menu"] = [{"intent": "startOptions", "text": "Start options", "symbol": "slider.horizontal.3"},
                                              {"intent": "selectionMode", "text": "Select tickets", "symbol": "checkmark.circle"}]
                    page["form"] = {"id": "options", "trigger": "submit", "buttons": [], "fields": [
                        {"id": "model", "control": "picker", "text": "Model preset", "value": "auto",
                         "options": [{"text": "Automatic", "value": "auto"}, {"text": "Example", "value": "example"}]},
                        {"id": "limits", "control": "chips", "text": "Override limits", "value": "idle",
                         "options": [{"text": "Idle time", "value": "idle"}, {"text": "Reserve", "value": "reserve"}]}]}
                    page["views"] = [{"id": key, "text": label, "count": count, "address": address}
                                     for key, label, count, address in [
                                         ("next", "Up next", 228, ""), ("epics", "Epics", 89, "view=epics"),
                                         ("sessions", "Sessions", 109, "origin=sessions"),
                                         ("reports", "Reports", 5, "origin=reports"), ("inbox", "Inbox", 0, "origin=inbox")]]
                    page["sections"] = [group("plans", "Your queue", [{"id": "plan", "text": "Review permissions",
                        "detail": "codex · 6 of 18 done"}]), group("next", "Up next", [
                        {"id": str(i), "text": "APP-" + str(i) + " · " + title,
                         "detail": "Ready · Predicted Opus · high priority · low difficulty", "link": {"route": "/ticket",
                         "presentation": "native", "input": {"id": "APP-" + str(i)}}}
                        for i, title in enumerate(["Preserve the saved workspace", "Reconcile stale requests",
                            "Check the release branch", "Refresh the provider catalog", "Support keyboard navigation"], 8)])]
                self.session_verified.set()
                self.authenticated_page.set()
                return self.reply(200, json.dumps(page).encode(), **{"Content-Type": "application/json"})
            if body.get("route") == "/controls" and self.native:
                page = {"presentation": "native", "version": 1, "route": "/controls", "requires": ["controlsPage"],
                        "layout": "list", "state": "ready", "revision": str(self.waiting), "panel": {"text": "Controls"},
                        "sections": [], "invalidateOn": ["jobs"],
                        "badges": {"/runs": self.waiting, "/": self.waiting + 3, "/controls": 3}}
                return self.reply(200, json.dumps(page).encode(), **{"Content-Type": "application/json"})
            if body.get("route") == "/settings":
                if not self.native:
                    return self.reply(200, b'{"presentation":"legacy","reason":"disabled"}')
                page = {"presentation": "native", "version": 1, "route": "/settings", "requires": ["settings.v1"],
                        "changes": 0, "base": "a" * 64, "tabs": [{"id": "projects", "text": "Projects", "groups": [
                            {"id": "source", "text": "Discovery", "menu": [], "actions": [], "fields": [
                                {"id": "file", "text": "Prompt file", "control": "text", "value": ""}]}]}]}
                return self.reply(200, json.dumps(page).encode(), **{"Content-Type": "application/json"})
            if body.get("route") in ("/runs", "/screens/recent"):
                if not self.native:
                    return self.reply(200, b'{"presentation":"legacy","reason":"disabled"}')
                runs = body["route"] == "/runs"
                item = {"id": "entry", "text": "Recent work" if runs else "APP-8", "link": {
                    "presentation": "native", "route": "/screens/recent" if runs else "/ticket"}}
                if not runs:
                    item["link"]["input"] = {"id": "APP-8"}
                page = {"presentation": "native", "version": 1, "route": body["route"], "requires": ["screen.v1"],
                        "layout": "list", "state": "ready", "revision": "one", "panel": {"text": "Runs" if runs else "Recent"},
                        "sections": [{"id": "runs" if runs else "work", "rows": [item]}]}
                if runs:
                    page["panel"]["buttons"] = [{"intent": "refresh", "text": "Refresh", "symbol": "arrow.clockwise"}]
                    page["panel"]["menu"] = [{"intent": "filter", "text": "Filter runs", "symbol": "line.3.horizontal.decrease"},
                                             {"intent": "copyLink", "text": "Copy page link", "symbol": "link"}]
                    page["filters"] = {"text": "", "searchLabel": "Find a run", "fields": []}
                SignInFixture.native_read = True
                self.session_verified.set()
                self.authenticated_page.set()
                return self.reply(200, json.dumps(page).encode(), **{"Content-Type": "application/json"})
            if body.get("route") == "/ticket" and "ticket" in body["capabilities"]:
                key = body["input"]["id"]
                number = int(key.split("-")[1])
                following = f"APP-{number + 1}"
                page = {"presentation": "native", "route": "/ticket", "version": 1, "requires": ["ticket"],
                        "layout": "detail", "state": "ready", "revision": key,
                        "panel": {"text": key, "menu": [{"intent": "copyLink", "text": "Copy link"}]},
                        "head": {"id": key, "text": f"Check build {number}", "detail": "Example · High priority"},
                        "form": {"id": "ticket", "trigger": "submit", "buttons": [], "fields": [
                            {"id": "tab", "text": "Ticket view", "control": "segment", "value": "ticket",
                             "options": [{"value": "ticket", "text": "Ticket"}, {"value": "runs", "text": "Runs"}]}]},
                        "sections": [{"id": "waits", "heading": {"text": "Waits on"}, "when": {"field": "tab", "equals": "ticket"},
                                      "rows": [{"id": "next", "text": following, "detail": "Verify the build",
                                                "link": {"route": "/ticket", "presentation": "native", "input": {"id": following}},
                                                "menu": [{"intent": "open", "text": "Open ticket"}, {"intent": "copyLink", "text": "Copy link"}]}]}]}
                return self.reply(200, json.dumps(page).encode(), **{"Content-Type": "application/json"})
            if body.get("route") == "/start" and "start.v1" in body["capabilities"] and 1 in body["versions"]:
                values = body["input"]
                if values.get("link") != "APP-8":
                    return self.reply(400)
                page = {"presentation": "native", "route": "/start", "version": 1, "requires": ["start.v1"],
                        "layout": "list", "state": "ready", "revision": "fixture", "numbering": "",
                        "panel": {"text": "Start a run", "buttons": [{"intent": "refresh", "text": "Refresh", "symbol": "arrow.clockwise"}]},
                        "form": {"id": "start", "trigger": "submit", "buttons": [
                            {"intent": "apply", "text": "Review start", "symbol": "play.fill"}],
                            "fields": [{"id": "project", "text": "Project", "control": "picker", "value": "APP",
                                        "options": [{"value": "APP", "text": "APP"}]},
                                       {"id": "tickets", "text": "Ticket number or key", "control": "text", "value": values.get("tickets", "8")},
                                       {"id": "limits", "text": "Override limits", "control": "chips", "value": values.get("limits", "labels"),
                                        "options": [{"value": "labels", "text": "Label limits"}]}]}, "sections": []}
                if values.get("review") == "yes" and values.get("tickets") == "8" and values.get("limits") == "":
                    page["decision"] = {"title": "Start APP-8?", "message": "Respect all limits", "confirm": "Start",
                                        "items": [{"subjectId": "APP-8", "revision": "e" * 64, "parameters": {"ticket": "APP-8"}}]}
                return self.reply(200, json.dumps(page).encode(), **{"Content-Type": "application/json"})
            if body.get("route") != "/runs/:id" or 1 not in body["versions"]:
                return self.reply(400)
            required = ["rail", "controls", "lists", "runDetail"]
            page = {"presentation": "legacy", "reason": "disabled"}
            if body["input"] == {"id": "run-1"} and set(required) <= set(body["capabilities"]):
                page = {"presentation": "native", "route": "/runs/:id", "version": 1, "requires": required,
                        "input": body["input"], "layout": "detail", "state": "ready", "revision": "first",
                        "panel": {"text": "Run", "buttons": [{"intent": "refresh", "text": "Refresh", "symbol": "arrow.clockwise"}]},
                        "head": {"id": "run-1", "text": "APP-1", "detail": "Check the build"},
                        "sections": [{"id": "timing", "rows": [{"id": "created", "text": "Created", "detail": "Monday"}]}]}
            return self.reply(200, json.dumps(page).encode(), **{"Content-Type": "application/json"})
        if self.path == "/__paired-ready":
            with SignInFixture.lock:
                if self.mode != "pairing" or self.cookie not in self.headers.get("Cookie", "").split("; "):
                    return self.reply(403)
                self.authenticated_page.set()
            return self.reply(204)
        if self.path == "/__native-read":
            return self.reply(204 if self.native_read else 409)
        if self.path == "/__next-poll":
            return self.reply(204 if self.next_poll.wait(10) else 409)
        if self.path == "/__more-waiting":
            SignInFixture.waiting = 2
            return self.reply(204)
        if self.path == "/__rollback":
            SignInFixture.native = False
            return self.reply(204)
        if self.path in ("/__installed", "/__native"):
            with SignInFixture.lock:
                SignInFixture.mode = "pairing"
                SignInFixture.installed = True
                SignInFixture.native = self.path == "/__native"
                SignInFixture.auth_requested = Event()
                header = self.session_cookie()
            return self.reply(204, **{"Set-Cookie": header})
        if self.path == "/__pairing":
            with SignInFixture.lock:
                SignInFixture.mode = "pairing"
                SignInFixture.pairing_code = "a" * 32
            return self.reply(204)
        if self.path == "/api/session" and self.mode == "pairing":
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            with SignInFixture.lock:
                if (not self.pairing_code or body != {"code": self.pairing_code}
                        or self.headers.get("Origin") != "http://" + self.headers["Host"]):
                    return self.reply(401)
                SignInFixture.pairing_code = None
            return self.reply(200, b'{"ok":true}', **{"Content-Type": "application/json",
                              "Set-Cookie": self.session_cookie()})
        if self.path == "/__reset":
            SignInFixture.reset()
            return self.reply(204)
        if self.path == "/__offline":
            return self.reply(204 if SignInFixture.offline.wait(30) else 409)
        if self.path in ("/__gateway", "/__fail"):
            SignInFixture.mode = self.path[3:]
            return self.reply(204)
        if self.path == "/__hold":
            SignInFixture.mode = "hold"
            return self.reply(204)
        if self.path == "/__serve":
            # A load that was to hang must have arrived first, or the retry after it would prove nothing.
            if SignInFixture.mode == "hold" and not SignInFixture.held.wait(30):
                return self.reply(409)
            SignInFixture.mode = "serve"
            return self.reply(204)
        if self.path == "/__auth-requested":
            return self.reply(204 if SignInFixture.auth_requested.wait(30) else 409)
        if self.path == "/__login-redirect":
            return self.reply(204 if self.login_redirected.wait(30) else 409)
        if self.path in ("/__exchange", "/__signed-in"):
            # A verified cookie (or native exchange) and a ready page are distinct milestones.
            # Cold WebKit startup must not consume the module loader's wait.
            with SignInFixture.lock:
                verified, page = self.session_verified, self.authenticated_page
                pairing = self.mode == "pairing"
            if not verified.wait(30):
                print("Session was not verified", flush=True)
                return self.reply(409)
            if not pairing and not SignInFixture.native_exchange:
                print("WebKit redeemed the grant instead of the native session transport", flush=True)
                return self.reply(422)
            if self.path == "/__exchange":
                return self.reply(409 if pairing else 204)
            if not page.wait(30):
                print("Authenticated page did not become ready", flush=True)
                return self.reply(409)
            return self.reply(204)
        if self.path == "/__retried":
            return self.reply(204 if SignInFixture.retried.wait(30) else 409)
        if self.path != "/api/auth/native/exchange":
            return self.reply(404)
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        challenge = base64.urlsafe_b64encode(hashlib.sha256(body["verifier"].encode()).digest()).decode().rstrip("=")
        with SignInFixture.lock:
            SignInFixture.native_exchange = (self.headers.get("X-Forge-Native") == "session"
                                             and self.headers.get("Origin") == "http://" + self.headers["Host"])
            verified = self.grants.pop(body["code"], None) == challenge
            session_verified, cookie = self.session_verified, self.cookie
        if not verified:
            return self.reply(403)
        self.reply(200, b'{"returnTo":"/"}', **{"Content-Type": "application/json",
                  "Set-Cookie": cookie + "; Path=/; HttpOnly; SameSite=Lax"})
        session_verified.set()

    def log_request(self, code="-", size="-"):
        # Keep callback parameters and session cookies out of the test log.
        print(self.command, urlsplit(self.path).path, code, flush=True)


parser = argparse.ArgumentParser()
parser.add_argument("-only-testing", action="append", default=[])
parser.add_argument("-test-iterations", type=int)
parser.add_argument("-derivedDataPath", default=str(root / "build/ios"))
args = parser.parse_args([arg.replace("-only-testing:", "-only-testing=", 1) for arg in sys.argv[1:]])
cases = {f"{target}/{key}" for target in ("HostedTests", "FactoryUITests") for key in inventory(target)}
selected = set()
for selector in args.only_testing:
    matches = {key for key in cases if key == selector or key.startswith(selector + "/")}
    if not matches:
        sys.exit(f"No tests matched {selector}")
    selected.update(matches)
if not args.only_testing:
    selected = cases
print("Selected:", *sorted(selected), flush=True)

# Count messages at the WebKit boundary. XCTest only sees the resulting native controls.
if not args.only_testing:
    bridge = subprocess.run(
        ["node", str(fixture / "duo-regressions.mjs")], stdout=subprocess.PIPE, text=True,
        env={**os.environ, "FIXTURE_TEST": "rail posts only changed states"},
    )
    print(bridge.stdout, end="", flush=True)
    bridge.check_returncode()
    if not bridge.stdout.strip():
        sys.exit("No rail bridge test matched")

with tempfile.TemporaryDirectory() as directory:
    site = Path(directory)
    for resource in (root / "web").iterdir():
        if resource.name != "index.html":
            (site / resource.name).symlink_to(resource)
    # Both the fixture and the app must import the same instances of the router and store.
    (site / "index.html").write_text((fixture / "ticket.html").read_text().replace("/web/style.css", "/style.css"))
    # ticket.js imports helpers from its sibling scripts.
    for script in fixture.glob("*.js"):
        (site / script.name).write_text(script.read_text().replace("../../web/", "/"))
    handler = functools.partial(SignInFixture, directory=site)
    with ThreadingHTTPServer(("localhost", 0), handler) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        host = "localhost:" + str(server.server_port)
        # All targets share products and a single simulator lease. Keep the port bound across both actions.
        common = ["xcodebuild", "-quiet", "-project", str(ios / "Factory.xcodeproj"),
                  "-scheme", "Factory", "-configuration", "Debug", "-derivedDataPath", args.derivedDataPath,
                  "FACTORY_HOST=" + host]
        env = {**os.environ, "TEST_RUNNER_FACTORY_HOST": host, "TEST_POOL_HOST": "local",
               "TEST_RUNNER_OS_ACTIVITY_DT_MODE": "NO"}
        device = os.getenv("FACTORY_SIMULATOR", "platform=iOS Simulator,name=iPhone Duo,OS=latest")
        hosted = (env.get("GITHUB_ACTIONS") == "true" and env.get("RUNNER_ENVIRONMENT") == "github-hosted"
                  and env.get("RUNNER_ARCH") == "ARM64" and "FACTORY_SIMULATOR" not in env)
        # A default local run uses a native simulator on this Mac. An explicit
        # destination may request another architecture, so leave it to Xcode.
        if hosted or (not os.getenv("GITHUB_ACTIONS") and "FACTORY_SIMULATOR" not in env
                      and platform.machine() == "arm64"):
            common.append("ARCHS=arm64")
        products = Path(args.derivedDataPath).resolve() / "Build" / "Products"
        fresh = not products.exists()
        start = monotonic()
        with ThreadPoolExecutor(max_workers=1) as pool:
            tool = env.get("FACTORY_SIMSLIM")
            boot = pool.submit(prepare, tool) if hosted and tool else None
            subprocess.run([*common, "-destination", "generic/platform=iOS Simulator", "build-for-testing"],
                           check=True, env=env)
            print(f"Build {monotonic() - start:.2f}s", flush=True)
            if boot:
                device = boot.result() or device
        if not os.getenv("GITHUB_ACTIONS"):
            env["TEST_POOL_REQUIRE_SIMLOCK"] = "1"
        print(f"Starting XCTest at {monotonic() - start:.2f}s on {device}", flush=True)
        # Preserve diagnostics for failed cases after removing the disposable site.
        results = Path(args.derivedDataPath).resolve() / "Logs" / "Test"
        results.mkdir(parents=True, exist_ok=True)
        # A clean build has one matching test manifest. Use it directly rather
        # than resolving the project again. Never guess among incremental products.
        manifests = list(products.glob("Factory_*.xctestrun")) if fresh else []
        test_command = ["xcodebuild", "-quiet", "-xctestrun", manifests[0]] if len(manifests) == 1 else common
        # A failed PR should publish its hosted failures before paying for system launches.
        # Both phases reuse the same products, fixture and hosted runner destination.
        batches = [args.only_testing]
        if (env.get("GITHUB_ACTIONS") == "true" and env.get("GITHUB_EVENT_NAME") == "pull_request"
                and set(args.only_testing) == {"HostedTests", "FactoryUITests"}):
            batches = [["HostedTests"], ["FactoryUITests"]]
        try:
            for batch in batches:
                expected = selected if len(batches) == 1 else {case for case in selected if case.startswith(batch[0] + "/")}
                bundle = results / ("Rail-" + secrets.token_hex(6) + ".xcresult")
                print(f"Results: {bundle}", flush=True)
                launched = monotonic()
                run = subprocess.run([*test_command, "-parallel-testing-enabled", "NO", "-destination", device,
                                      "-resultBundlePath", bundle, "test-without-building",
                                      *(["-test-iterations", str(args.test_iterations)] if args.test_iterations is not None else []),
                                      *["-only-testing:" + item for item in batch]], env=env)
                finished = monotonic()
                rows = list(xcode_rows(bundle))
                print(f"XCTest {finished - launched:.2f}s, result read {monotonic() - finished:.2f}s", flush=True)
                report(expected, rows, run.returncode, monotonic() - start)
        finally:
            SignInFixture.release.set()
            server.shutdown()
