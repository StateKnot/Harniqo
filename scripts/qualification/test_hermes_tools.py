#!/usr/bin/env python3
"""Component evidence only: bounded native profile tools and probe validation.

No model, HTTP listener, container, VM or native gateway is executed.
"""
from __future__ import annotations

import base64
import hashlib
import importlib.util
import io
import json
from email.message import Message
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PROBE = load("harniqo_native_probe", ROOT / "scripts/qualification/probe_hermes.py")


class Response(io.BytesIO):
    status = 200

    def __init__(self, data):
        super().__init__(data)
        self.headers = Message()
        self.headers["Content-Type"] = "text/event-stream"


def frame(seq, name="tool.started", run_id="run_test"):
    return (f"id: {seq}\ndata: " + json.dumps({"seq": seq, "event": name, "run_id": run_id}) + "\n\n").encode()


class SSEValidationTests(unittest.TestCase):
    def test_real_frame_format_and_cursor_resume(self):
        first = PROBE.read_sse(Response(b": open\n\n" + frame(0) + frame(1)), "run_test", first_only=True)
        rest = PROBE.read_sse(Response(b": open\n\n" + frame(1) + frame(2, "run.completed")), "run_test", previous=0)
        self.assertEqual([e["seq"] for e in first + rest], [0, 1, 2])

    def test_duplicate_gap_wrong_run_and_missing_cursor_rejected(self):
        for raw, cursor in [(frame(0), 0), (frame(2), 0), (frame(0, run_id="other"), -1),
                            (b'data: {"event":"replay.truncated"}\n\n', -1)]:
            with self.subTest(raw=raw), self.assertRaises(PROBE.Rejected):
                PROBE.read_sse(Response(raw), "run_test", previous=cursor)

    def test_incomplete_frame_and_oversized_line_rejected(self):
        for raw in [b'id: 0\ndata: {"seq":0}', b":" + b"x" * 65536 + b"\n"]:
            with self.subTest(length=len(raw)), self.assertRaises(PROBE.Rejected):
                PROBE.read_sse(Response(raw), "run_test")

    def test_duplicate_json_key_and_nonfinite_values_rejected(self):
        for raw in ['{"seq":0,"seq":1}', '{"value":NaN}']:
            with self.subTest(raw=raw), self.assertRaises(PROBE.Rejected):
                PROBE.json_value(raw)

    def test_canonical_poll_omits_flags_but_terminal_sse_proves_completion(self):
        status = {"run_id": "run_test", "session_id": "session_test", "status": "completed",
                  "output": "receipt", "usage": {"total_tokens": 100}}
        event = {"run_id": "run_test", "event": "run.completed", "completed": True,
                 "partial": False, "interrupted": False}
        PROBE.validate_terminal(status, event, "run_test", "session_test")
        PROBE.validate_terminal(dict(status, completed=True, partial=False, interrupted=False),
                                event, "run_test", "session_test")

    def test_terminal_sse_missing_or_failure_flags_and_conflicting_poll_rejected(self):
        status = {"run_id": "run_test", "session_id": "session_test", "status": "completed"}
        event = {"run_id": "run_test", "event": "run.completed", "completed": True,
                 "partial": False, "interrupted": False}
        for key, bad in [("completed", False), ("partial", True), ("interrupted", True)]:
            for source in ("poll", "sse", "missing_sse"):
                bad_status, bad_event = dict(status), dict(event)
                if source == "poll":
                    bad_status[key] = bad
                elif source == "sse":
                    bad_event[key] = bad
                else:
                    bad_event.pop(key)
                with self.subTest(key=key, source=source), self.assertRaises(PROBE.Rejected):
                    PROBE.validate_terminal(bad_status, bad_event, "run_test", "session_test")


class ProfileToolTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="harniqo-tool-component-")
        self.workspace = Path(self.temporary.name).resolve()
        self.registrations = []
        fake = types.ModuleType("tools.registry")
        fake.registry = types.SimpleNamespace(register=lambda **kwargs: self.registrations.append(kwargs))
        audit = types.ModuleType("transport_audit")
        audit.install = lambda: None
        with patch.dict("sys.modules", {"tools.registry": fake, "transport_audit": audit}):
            self.tools = load("harniqo_component_tools", ROOT / "deploy/qualification/hermes/entrypoint.py")
        self.tools.WORKSPACE = self.workspace
        self.nonce = "a4e4e8dcee8fddbb"
        self.content = "qualification component ✓"

    def tearDown(self):
        self.temporary.cleanup()

    def test_mcp_pins_and_gateway_call(self):
        handler = next(r for r in self.registrations if r["name"] == "harniqo_mcp")
        config = dict(base_url="https://gateway.invalid:10089/v1", tool_step_protocol=1,
                      tool_policy=dict(read_inputs=False, write_output="disabled", clarify=False))
        pin = dict(installation_id="00000000-0000-4000-8000-000000000001", manifest_sha256="c"*64,
                   name="reports", version="1.0", tools=["lookup"])
        invoke = lambda **a: json.loads(handler["handler"](a))
        with patch.object(self.tools, "_model_configuration", return_value=config), \
                patch.object(self.tools, "_read_private_file", return_value=b"a"*64), \
                patch.object(self.tools.ssl, "create_default_context"), \
                patch.object(self.tools.http.client, "HTTPSConnection") as connect:
            self.assertFalse(handler["check_fn"]())
            config["mcp"] = [pin]
            self.assertTrue(handler["check_fn"]())
            for invalid in [dict(service=0, tool="lookup"), dict(service=True, tool="lookup"),
                            dict(service=1, tool="admin"), dict(service=1, tool="lookup", endpoint="other")]:
                self.assertIn("error", invoke(action="call", arguments={}, **invalid))
            connect.assert_not_called()
            client = connect.return_value
            response = client.getresponse.return_value
            response.status = 204
            self.assertEqual(invoke(action="list")["services"][0]["tools"], ["lookup"])
            response.status = 200
            response.read.return_value = b'{"content":[{"type":"text","text":"ok"}]}'
            self.assertEqual(invoke(action="call", service=1, tool="lookup", arguments={"n": 1})["content"][0]["text"], "ok")
            self.assertEqual(client.request.call_count, 2)
            method, path, body, headers = client.request.call_args.args
            self.assertEqual((method,path), ("POST","/harniqo/v1/mcp"))
            self.assertEqual(json.loads(body)["installation_id"], pin["installation_id"])
            self.assertEqual(headers["Authorization"], "Bearer "+"a"*64)
            client.request.side_effect = TimeoutError()
            self.assertEqual(invoke(action="call", service=1, tool="lookup", arguments={})["error"], "mcp_result_unconfirmed")
            self.assertEqual(client.request.call_count, 3)

    def test_workspace_memory_restart_concurrency_clear_and_scope(self):
        from concurrent.futures import ThreadPoolExecutor
        policy = dict(read_inputs=False, write_output="disabled", clarify=False)
        scope = "a" * 64
        config = {"tool_policy": policy, "memory": {"mode": "workspace", "scope": scope}}
        tool = next(r for r in self.registrations if r["name"] == "harniqo_memory")
        def invoke(**args):
            return json.loads(tool["handler"](args))
        home = self.workspace / "home"
        home.mkdir(mode=0o700)
        with patch.object(self.tools, "HOME", home), patch.object(self.tools, "_model_configuration", return_value=config):
            self.tools._prepare_home({}, scope)
            self.assertTrue(tool["check_fn"]())
            initial = invoke(action="read")
            self.assertEqual(initial["text"], "")
            change = dict(action="replace", revision=initial["revision"])
            self.assertIn("error", invoke(**change, text="长"*1400))
            self.assertIn("error", invoke(**change, text="test", path="/tmp/other"))
            with ThreadPoolExecutor(max_workers=2) as pool:
                writes = list(pool.map(lambda v: invoke(**change, text=v), ["中文偏好", "并发更新"]))
            self.assertEqual(sum(w.get("ok", False) for w in writes), 1)
            self.assertIn({"error": "revision_changed_read_again"}, writes)
            self.tools._prepare_home({}, scope)
            saved = invoke(action="read")
            self.assertIn(saved["text"], ("中文偏好", "并发更新"))
            with self.assertRaises(ValueError):
                self.tools._prepare_home({}, "b"*64)
            config["memory"]["scope"] = "b"*64
            self.assertEqual(invoke(action="read"), {"error": "workspace_memory_unavailable"})
            config["memory"]["scope"] = scope
            self.assertTrue(invoke(action="clear", revision=saved["revision"])["ok"])
            self.assertEqual(invoke(action="read")["text"], "")
            (home/"harniqo-note.json").unlink()
            with self.assertRaises(FileNotFoundError):
                self.tools._prepare_home({}, scope)
            (home/"harniqo-note.json").symlink_to(home/"config.yaml")
            self.assertIn("error", invoke(action="read"))

    def test_memory_denied_without_policy_or_gateway_step(self):
        tool = next(r for r in self.registrations if r["name"] == "harniqo_memory")
        policy = dict(read_inputs=True, write_output="approval", clarify=True)
        for config in ({}, {"tool_policy": policy}, {"tool_policy": policy, "memory": {"mode": "disabled"}},
                       {"tool_policy": policy, "memory": {"mode": "global"}}):
            with patch.object(self.tools, "_model_configuration", return_value=config):
                self.assertFalse(tool["check_fn"]())
                self.assertEqual(json.loads(tool["handler"]({"action": "read"}))["error"], "workspace_step_denied")
        config = dict(tool_policy=policy, memory=dict(mode="workspace", scope="a"*64), tool_step_protocol=1,
                      base_url="https://10.0.0.1:10060/v1")
        with patch.object(self.tools, "_model_configuration", return_value=config), \
                patch.object(self.tools, "_read_private_file", return_value=b"a"*64), \
                patch.object(self.tools.ssl, "create_default_context"), \
                patch.object(self.tools.http.client, "HTTPSConnection") as connect, \
                patch.object(self.tools, "_workspace_note") as store:
            connect.return_value.getresponse.return_value.status = 403
            self.assertEqual(json.loads(tool["handler"]({"action": "clear"}))["error"], "workspace_step_denied")
            connect.return_value.request.assert_called_once()
            store.assert_not_called()

    def test_frozen_skill_instructions_keep_native_history_and_tool_permissions_separate(self):
        body = "---\nname: outline\ndescription: Summarize\n---\n列出要点。"
        ref = dict(name="outline", version="1.2.0", content=body, sha256=hashlib.sha256(body.encode()).hexdigest())
        policy = dict(read_inputs=False, write_output="disabled", clarify=False)
        preload = self.tools._skill_instructions
        self.assertIsNone(preload({})(None))
        for invalid in ({"skills": [ref]}, {"tool_policy": policy, "skills": [ref, ref]},
                        {"tool_policy": policy, "skills": [dict(ref, content=body+"!")]},
                        {"tool_policy": policy, "skills": [dict(ref, path="/private")]}):
            with self.assertRaises(ValueError):
                preload(invalid)
        frozen = preload({"tool_policy": policy, "skills": [ref]})
        ref["content"] = "changed"
        self.assertEqual(frozen(None), "[Deployment skill outline@1.2.0]\nSummarize\n列出要点。")
        self.assertEqual(frozen("prior"), frozen(None)+"\n\nprior")
        self.assertFalse(self.tools._allowed("harniqo_write_output", policy))

    def test_policy_filters_discovery_and_denies_direct_dispatch_before_gateway(self):
        policy = {"read_inputs": True, "write_output": "disabled", "clarify": False}
        config = {"tool_policy": policy, "tool_step_protocol": 1}
        with patch.object(self.tools, "_read_private_file", side_effect=lambda *a, **kw: json.dumps(config)), \
                patch.object(self.tools.http.client, "HTTPSConnection") as connect:
            visible = lambda: [t["name"] for t in self.registrations if t["check_fn"]()]
            self.assertEqual(visible(), ["harniqo_list_inputs", "harniqo_read_input"])
            policy["read_inputs"] = False
            self.assertEqual(visible(), [])
            for tool in self.registrations:
                self.assertEqual(json.loads(tool["handler"]({}))["error"], "workspace_step_denied")
            self.assertEqual(json.loads(self.tools.harniqo_clarify([]))["error"], "workspace_step_denied")
            policy.update(write_output="approval", clarify=True)
            self.assertEqual(visible(), ["harniqo_write_output"])
            self.assertTrue(self.tools._visible("harniqo_clarify"))
            policy["write_output"] = "automatic"
            self.assertEqual(visible(), [])
            self.assertEqual(json.loads(self.tools.harniqo_clarify([]))["error"], "workspace_step_denied")
            connect.assert_not_called()

    def test_all_registered_tools_require_a_step_before_side_effects(self):
        args = {"nonce": self.nonce, "content": self.content}
        with patch.object(self.tools, "_authorize_step", return_value=False) as gate:
            for tool in self.registrations:
                self.assertEqual(json.loads(tool["handler"](args))["error"], "workspace_step_denied")
            self.assertEqual(gate.call_count, len(self.registrations))
        self.assertFalse((self.workspace / self.tools.RESULT).exists())
        write = next(r["handler"] for r in self.registrations if r["name"] == "qualification_write_file")
        with patch.object(self.tools, "_authorize_step", side_effect=TimeoutError):
            self.assertEqual(json.loads(write(args))["error"], "workspace_step_denied")
        self.assertFalse((self.workspace / self.tools.RESULT).exists())
        with patch.object(self.tools, "_authorize_step", return_value=True):
            write(args)
        self.assertTrue((self.workspace / self.tools.RESULT).exists())

    def test_inline_clarify_charges_a_step_and_preserves_the_native_callback(self):
        ask = self.tools.harniqo_clarify
        questions = [{"question": "交付格式？", "choices": ["PDF", "文本"]}]
        module = types.SimpleNamespace(_normalize_questions=lambda q: (q, None),
                                       clarify_tool=lambda q, callback: callback(q))
        with patch.dict("sys.modules", {"tools.clarify_tool": module}), patch.object(self.tools, "_authorize_step") as step:
            step.return_value = False
            self.assertEqual(json.loads(ask(questions))["error"], "workspace_step_denied")
            step.return_value = True
            self.assertEqual(ask(questions, callback=lambda q: q[0]["question"]), "交付格式？")
            self.assertIn("error", json.loads(ask([{"question": "test", "choices": ["a", "a"]}])))
            self.assertEqual(step.call_count, 3)

    def test_step_rpc_uses_only_vm_gateway_and_never_sends_tool_arguments(self):
        config = {"base_url": "https://10.0.0.1:10070/v1", "model": "fixture"}
        def read(path, require_read_only, maximum=16384):
            self.assertTrue(require_read_only)
            return json.dumps(config).encode() if path.endswith("model.json") else b"a" * 64
        with patch.object(self.tools, "_read_private_file", side_effect=read), \
                patch.object(self.tools.ssl, "create_default_context") as trust, \
                patch.object(self.tools.http.client, "HTTPSConnection") as connect:
            self.assertTrue(self.tools._authorize_step("harniqo_read_input"))
            connect.assert_not_called()
            config["tool_step_protocol"] = 1
            client = connect.return_value
            for status in (403, 302, 200, 204):
                client.getresponse.return_value.status = status
                self.assertEqual(self.tools._authorize_step("harniqo_read_input"), status == 204)
                self.assertEqual(client.request.call_args.args[:2], ("POST", "/harniqo/v1/tool-steps"))
                self.assertEqual(set(json.loads(client.request.call_args.args[2])), {"step_id"})
            trust.assert_called_with(cafile="/run/config/gateway-ca.pem")
            self.assertEqual(client.close.call_count, 4)

    def loop(self):
        written = json.loads(self.tools.qualification_write_file({"nonce": self.nonce, "content": self.content}))
        read = json.loads(self.tools.qualification_read_file({"nonce": self.nonce}))
        raw = (self.workspace / self.tools.RESULT).read_bytes()
        return written, read, raw

    def stage_input(self, data):
        import uuid
        attempt, upload_id, snapshot = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
        root = self.workspace / ("harniqo-run-" + attempt)
        (root / "inputs").mkdir(parents=True)
        (root / "outputs").mkdir()
        metadata = {"uploadId": upload_id, "filename": "input.txt", "mediaType": "text/plain",
                    "byteSize": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        (root / "inputs" / upload_id).write_bytes(data)
        (root / "inputs" / upload_id).chmod(0o444)
        (root / "manifest.json").write_text(json.dumps({"assignment": {"attemptId": attempt, "inputSnapshotId": snapshot},
                                                       "snapshotId": snapshot, "files": [metadata]}))
        (root / "manifest.json").chmod(0o444)
        active = self.workspace / "harniqo-active-attempt.json"
        active.write_text(json.dumps({"attemptId": attempt}))
        active.chmod(0o444)
        return attempt, upload_id, root, active, metadata

    def test_native_text_pages_fit_tool_limit_and_reconstruct_original_bytes(self):
        data = ("文" * 10922 + "🚀" + "界" * 10922 + "\x01" * 65536 + "尾").encode()
        attempt, upload, *_ = self.stage_input(data)
        tool = next(item for item in self.registrations if item["name"] == "harniqo_read_input")
        args = {"attempt_id": attempt, "upload_id": upload}
        with patch.object(self.tools, "_authorize_step", return_value=True):
            offset = 0
            while offset < len(data):
                result = tool["handler"](args)
                self.assertLessEqual(len(result), tool["max_result_size_chars"])
                page = json.loads(result)
                self.assertNotIn("error", page)
                self.assertEqual(page["offset"], offset)
                end = page["next_offset"]
                self.assertGreater(end, offset)
                self.assertLessEqual(end - offset, args.get("length", 32768))
                self.assertEqual(page["content"].encode(), data[offset:end])
                self.assertEqual(page["eof"], end == len(data))
                offset = end
                args.update(offset=offset, length=65536)
            self.assertEqual(json.loads(tool["handler"](args))["content"], "")

    def test_native_read_rejects_invalid_text_and_preserves_binary_ranges(self):
        data = "字".encode() + b"\xff\xe2\x82"
        attempt, upload, *_ = self.stage_input(data)
        args = {"attempt_id": attempt, "upload_id": upload}
        for offset, length in [(0, 1), (1, 2), (0, 6), (4, 2)]:
            result = json.loads(self.tools.harniqo_read_input(dict(args, offset=offset, length=length)))
            self.assertIn("error", result)
            self.assertNotIn("content", result)
        result = json.loads(self.tools.harniqo_read_input(dict(args, offset=1, encoding="base64")))
        self.assertEqual(base64.b64decode(result["content"], validate=True), data[1:])
        self.assertEqual(result["next_offset"], len(data))

    def test_uploaded_input_and_downloadable_output_are_scoped_to_active_attempt(self):
        import uuid
        data = b"frozen uploaded input"
        attempt, upload_id, root, active, metadata = self.stage_input(data)
        listing = json.loads(self.tools.harniqo_list_inputs({"attempt_id": attempt}))
        self.assertEqual(listing["files"], [metadata])
        read = json.loads(self.tools.harniqo_read_input({"attempt_id": attempt, "upload_id": upload_id}))
        self.assertEqual(read["content"], data.decode())
        for malicious in ["../outside", str(uuid.uuid4())]:
            self.assertIn("error", json.loads(self.tools.harniqo_read_input({"attempt_id": attempt, "upload_id": malicious})))
        args = {"attempt_id": attempt, "filename": "result.txt", "content": "real output"}
        prompts = []
        def request(tool, reason, rule_key):
            prompts.append((tool, reason, rule_key))
            return decision

        gate = types.SimpleNamespace(_presence=lambda: (None, False, True, True), _yolo_active=lambda: False,
                                     approval_context=types.SimpleNamespace(_get_approval_mode=lambda: "manual"),
                                     request_tool_approval=request)
        def write():
            return json.loads(self.tools.harniqo_write_output(args))
        with patch.dict("sys.modules", {"tools.approval": gate}):
            for decision in (None, {}, {"approved": False}, {"approved": 1}):
                self.assertTrue(write()["denied"])
            decision = {"approved": True}
            with patch.object(gate, "_presence", return_value=(None, True, False, False)):
                self.assertTrue(write()["denied"])
            with patch.object(gate, "_yolo_active", return_value=True):
                self.assertTrue(write()["denied"])
            with patch.object(gate.approval_context, "_get_approval_mode", return_value="off"):
                self.assertTrue(write()["denied"])
            with patch.object(gate, "request_tool_approval", side_effect=TimeoutError):
                self.assertTrue(write()["denied"])
            self.assertEqual(list((root / "outputs").iterdir()), [])
            written = write()
            self.assertEqual(len(set(p[2] for p in prompts)), 5)
            tool, reason, _ = prompts[-1]
            self.assertEqual(tool, "harniqo_write_output")
            prefix, digest, details = reason.split(" ", 2)
            self.assertEqual(prefix, "harniqo.output.v1")
            self.assertEqual(digest, hashlib.sha256(details.encode()).hexdigest())
            self.assertEqual(json.loads(details), [attempt, "result.txt", "text/plain", 11,
                                                   hashlib.sha256(b"real output").hexdigest()])
            args["content"] = "replacement"
            decision = {"approved": False}
            self.assertTrue(write()["denied"])
            self.assertNotEqual(prompts[-1][1], reason)
            def stale(*args, **kwargs):
                active.chmod(0o600)
                active.write_text(json.dumps({"attemptId": str(uuid.uuid4())}))
                active.chmod(0o444)
                return {"approved": True}
            with patch.object(gate, "request_tool_approval", side_effect=stale):
                self.assertIn("error", write())
        self.assertTrue(written["ok"])
        self.assertEqual((root / "outputs" / (written["uploadId"] + ".data")).read_bytes(), b"real output")
        for name in ["../escaped", "CON.txt", "trailing."]:
            self.assertIn("error", json.loads(self.tools.harniqo_write_output({"attempt_id": attempt, "filename": name, "content": "bad"})))
        active.chmod(0o600)
        active.write_text(json.dumps({"attemptId": str(uuid.uuid4())}))
        active.chmod(0o444)
        self.assertIn("error", json.loads(self.tools.harniqo_list_inputs({"attempt_id": attempt})))
        active.chmod(0o600)
        (root / "manifest.json").chmod(0o600)
        (root / "inputs" / upload_id).chmod(0o600)

    def test_registration_and_real_write_read_receipt_hash(self):
        self.assertEqual([r["name"] for r in self.registrations], list(PROBE.TOOLS) +
                         ["qualification_wait", "qualification_approved_write", "harniqo_list_inputs", "harniqo_read_input", "harniqo_write_output", "harniqo_memory", "harniqo_mcp"])
        written, read, raw = self.loop()
        self.assertTrue(written["ok"])
        self.assertRegex(written["receipt"], r"^[0-9a-f]{48}$")
        self.assertEqual(read["receipt"], written["receipt"])
        self.assertEqual(read["content"], self.content)
        self.assertEqual(written["sha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(read["sha256"], written["sha256"])
        self.assertEqual((self.workspace / self.tools.RESULT).stat().st_mode & 0o777, 0o600)

    def test_unknown_path_field_oversize_and_bad_nonce_rejected(self):
        cases = [{"nonce": self.nonce, "content": "x", "path": "../escape"},
                 {"nonce": "../escape", "content": "x"},
                 {"nonce": self.nonce, "content": "中" * 683},
                 {"nonce": self.nonce, "content": "\ud800"},
                 {"nonce": self.nonce, "content": "x" * 2049}]
        for args in cases:
            with self.subTest(args_keys=list(args)):
                self.assertIn("error", json.loads(self.tools.qualification_write_file(args)))
        self.assertEqual(list(self.workspace.iterdir()), [])

    def test_reader_rejects_wrong_nonce_symlink_and_unsafe_permissions(self):
        _, _, raw = self.loop()
        self.assertIn("error", json.loads(self.tools.qualification_read_file({"nonce": "bbbbbbbb"})))
        path = self.workspace / self.tools.RESULT
        path.chmod(0o644)
        self.assertIn("error", json.loads(self.tools.qualification_read_file({"nonce": self.nonce})))
        path.unlink()
        target = self.workspace / "unrelated-private"
        target.write_bytes(raw)
        target.chmod(0o600)
        path.symlink_to(target)
        self.assertIn("error", json.loads(self.tools.qualification_read_file({"nonce": self.nonce})))
        self.assertEqual(target.read_bytes(), raw)

    def test_symlink_workspace_rejected(self):
        link = self.workspace / "linked-workspace"
        link.symlink_to(self.workspace, target_is_directory=True)
        self.tools.WORKSPACE = link
        result = json.loads(self.tools.qualification_write_file({"nonce": self.nonce, "content": "x"}))
        self.assertIn("error", result)
        self.assertFalse((self.workspace / self.tools.RESULT).exists())

    def messages(self, written, read):
        return [{"role": "assistant", "tool_calls": [{"id": "call_write", "function": {
                    "name": PROBE.TOOLS[0], "arguments": json.dumps({"nonce": self.nonce, "content": self.content})}}]},
                {"role": "tool", "tool_call_id": "call_write", "content": json.dumps(written)},
                {"role": "assistant", "tool_calls": [{"id": "call_read", "function": {
                    "name": PROBE.TOOLS[1], "arguments": json.dumps({"nonce": self.nonce})}}]},
                {"role": "tool", "tool_call_id": "call_read", "content": json.dumps(read)},
                {"role": "assistant", "content": self.nonce + " " + read["receipt"]}]

    def test_probe_validates_actual_component_artifact_and_native_shape(self):
        written, read, raw = self.loop()
        value = PROBE.validate_tools(self.messages(written, read), raw, self.nonce, self.content)
        self.assertTrue(value["receipt_verified"])
        self.assertEqual(value["artifact_sha256"], hashlib.sha256(raw).hexdigest())

    def test_missing_model_gate_preserves_saved_tools_and_numeric_usage(self):
        written, read, raw = self.loop()
        tools = PROBE.validate_tools(self.messages(written, read), raw, self.nonce, self.content)
        # This uses the canonical poll shape: model is only a request echo;
        # empty runtime.model must never be filled from that echo or expected.
        evidence = PROBE.metadata_evidence(
            {"status": "completed", "model": "approved-model", "runtime": {"model": ""},
             "usage": {"input_tokens": 12, "output_tokens": 5, "total_tokens": 17}}, "approved-model")
        record = {"stage": "native_tools_verified", "native_tools": tools, "terminal_status": "completed",
                  "native_api_case_passed": False, **evidence}
        report = self.workspace / "saved-report.json"
        PROBE.write_report(report, record)
        with self.assertRaises(PROBE.Rejected) as caught:
            PROBE.validate_metadata(evidence)
        self.assertEqual(caught.exception.code, "native_effective_model_not_reported")
        saved = json.loads(report.read_text())
        self.assertEqual(saved["native_tools"], tools)
        self.assertEqual(saved["usage"], {"input_tokens": 12, "output_tokens": 5, "total_tokens": 17})
        self.assertEqual(saved["model_evidence"]["status"], "not_reported")
        self.assertIsNone(saved["model_evidence"]["reported_model"])
        self.assertFalse(saved["native_api_case_passed"])

    def test_model_missing_mismatch_and_missing_usage_keep_distinct_failures(self):
        for result, expected_code in [
                ({"usage": {"total_tokens": 1}}, "native_effective_model_not_reported"),
                ({"runtime": {"model": "different-model"}, "usage": {"total_tokens": 1}},
                 "native_effective_model_mismatch"),
                ({"runtime": {"model": "approved-model"}}, "native_usage_missing"),
                ({"runtime": {"model": "approved-model"}, "usage": {"total_tokens": 0}},
                 "native_token_usage_missing")]:
            evidence = PROBE.metadata_evidence(result, "approved-model")
            with self.subTest(expected=expected_code), self.assertRaises(PROBE.Rejected) as caught:
                PROBE.validate_metadata(evidence)
            self.assertEqual(caught.exception.code, expected_code)
        valid = PROBE.metadata_evidence(
            {"runtime": {"model": "approved-model"}, "usage": {"total_tokens": 17}}, "approved-model")
        PROBE.validate_metadata(valid)
        self.assertEqual(valid["model_evidence"]["reported_model"], "approved-model")

    def test_invented_receipt_tool_result_or_call_identity_cannot_pass(self):
        written, read, raw = self.loop()
        for fault in ["receipt", "call_id", "tool_name", "final", "argument", "extra_call"]:
            messages = self.messages(written, read)
            if fault == "receipt":
                bad = dict(read, receipt="0" * 48)
                messages[3]["content"] = json.dumps(bad)
            elif fault == "call_id":
                messages[3]["tool_call_id"] = "call_other"
            elif fault == "tool_name":
                messages[0]["tool_calls"][0]["function"]["name"] = "terminal"
            elif fault == "final":
                messages[-1]["content"] = "invented_receipt"
            elif fault == "argument":
                messages[2]["tool_calls"][0]["function"]["arguments"] = '{"nonce":"different"}'
            else:
                messages.insert(0, messages[0])
            with self.subTest(fault=fault), self.assertRaises(PROBE.Rejected):
                PROBE.validate_tools(messages, raw, self.nonce, self.content)


if __name__ == "__main__":
    unittest.main()
