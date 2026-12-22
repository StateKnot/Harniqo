"""Controlled Hermes HTTP prompts for the workbench recovery test.

Run the registered Harniqo write tool on the connector's sealed workspace.
Only the upstream registry, model configuration and manual gateway are fixtures.
"""
import importlib.util
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import secrets
import sys
import time
from types import SimpleNamespace


def main():
    case = json.load(sys.stdin)
    route = "/v1/runs/" + case["run"]
    handlers = {}
    sys.modules["tools.registry"] = SimpleNamespace(registry=SimpleNamespace(
        register=lambda **spec: handlers.update({spec["name"]: spec["handler"]})))
    sys.modules["transport_audit"] = SimpleNamespace(install=lambda: None)
    source = Path(__file__).resolve().parents[2] / "deploy/qualification/hermes/entrypoint.py"
    module = importlib.util.spec_from_file_location("profile", source)
    profile = importlib.util.module_from_spec(module)
    module.loader.exec_module(profile)
    profile.WORKSPACE = Path(case["workspace"])
    profile._model_configuration = lambda: {
        "tool_policy": {"read_inputs": True, "write_output": "approval", "clarify": True}}
    outputs = profile.WORKSPACE / ("harniqo-run-" + case["attempt"]) / "outputs"

    def manual(tool, reason, rule_key):
        assert tool == "harniqo_write_output" and rule_key.startswith("harniqo_output_")
        prompt = secrets.token_hex(16)
        decision = None

        class Gateway(BaseHTTPRequestHandler):
            timeout = 3

            def log_message(self, *args):
                pass

            def reply(self, **data):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(dict(run_id=case["run"], **data)).encode())

            def authorized(self, path):
                return self.path == path and self.headers.get("Authorization") == "Bearer " + case["token"]

            def do_GET(self):
                if not self.authorized(route):
                    return self.send_error(403)
                self.reply(session_id=case["session"], status="waiting_for_approval", execution_generation=1,
                           pending_controls=[dict(kind="approval", prompt_id=prompt, execution_generation=1,
                                                  command=f"<{tool}> (plugin approval rule)",
                                                  choices=["once", "deny"], description=reason)])

            def do_POST(self):
                nonlocal decision
                if not self.authorized(route + "/approval"):
                    return self.send_error(403)
                answer = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if answer not in [dict(request_id=prompt, execution_generation=1, choice=c) for c in ("deny", "once")]:
                    return self.send_error(409)
                decision = answer["choice"]
                self.reply(status="resolved", prompt_id=prompt)

        with HTTPServer(("127.0.0.1", 10010), Gateway) as server:
            server.timeout = 1
            deadline = time.monotonic() + 45
            print("waiting", flush=True)
            while decision is None and time.monotonic() < deadline:
                server.handle_request()
        return {"approved": decision == "once"}

    sys.modules["tools.approval"] = SimpleNamespace(
        _presence=lambda: (None, False, True, True), _yolo_active=lambda: False,
        approval_context=SimpleNamespace(_get_approval_mode=lambda: "manual"), request_tool_approval=manual)
    write = handlers["harniqo_write_output"]
    args = dict(attempt_id=case["attempt"], filename="result.txt")
    first = json.loads(write(dict(args, content="do not publish")))
    assert first == {"ok": False, "denied": True, "error": "output_not_approved"}, first
    assert not list(outputs.iterdir())
    second = json.loads(write(dict(args, content=case["content"])))
    assert second["ok"], second
    assert (outputs / (second["uploadId"] + ".data")).read_bytes() == case["content"].encode()
    print("written", flush=True)


if __name__ == "__main__":
    main()
